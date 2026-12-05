import { type RunId, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { readContextPolicySync, type ContextPolicyConfig } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as CheckpointService from "./CheckpointService.ts";
import { measureNativeCoreStorage } from "./NativeCoreStorage.ts";
import * as NativeHistoryDeletion from "./NativeHistoryDeletion.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { planThreadRetention, prunableWorkItemTypes } from "./ThreadRetentionPlanner.ts";

const PRUNE_BATCH_SIZE = 50;
const INCREMENTAL_VACUUM_PAGES = 64;

export class ThreadRetentionError extends Schema.TaggedError<ThreadRetentionError>()(
  "ThreadRetentionError",
  {
    operation: Schema.String,
    threadId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ThreadRetentionReconcileResult {
  readonly prunedNativeCoreCount: number;
  readonly deletedWorkItemCount: number;
  readonly deletedNodeCount: number;
}

export interface ThreadRetentionPrunedItemsEvent {
  readonly threadId: ThreadId;
  readonly itemIds: ReadonlyArray<string>;
}

export interface ThreadRetentionServiceShape {
  /** Emits pruned turn-item IDs so downstream stores (e.g. translations) can drop orphan entries. */
  readonly streamPrunedItems: Stream.Stream<ThreadRetentionPrunedItemsEvent>;
  /** Deletes archived work items and orphan completed leaf nodes for specified runs in batches. */
  readonly pruneArchivedWorkItems: (input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
    readonly keepPlanItems: boolean;
  }) => Effect.Effect<
    { readonly deletedItemCount: number; readonly deletedNodeCount: number },
    ThreadRetentionError
  >;
  /**
   * Enforces hot rollback retention for a thread:
   * - Deletes retired native provider sessions strictly outside the hot zone.
   * - Strips archived non-conversation work items outside the hot zone while keeping full Q&A.
   */
  readonly reconcileThreadRetention: (
    threadId: ThreadId,
    options?: { readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig },
  ) => Effect.Effect<ThreadRetentionReconcileResult, ThreadRetentionError>;
}

export class ThreadRetentionService extends Context.Service<
  ThreadRetentionService,
  ThreadRetentionServiceShape
>()("t3/orchestration-v2/ThreadRetentionService") {}

export const layer: Layer.Layer<
  ThreadRetentionService,
  never,
  | SqlClient.SqlClient
  | ServerConfig.ServerConfig
  | Orchestrator.OrchestratorV2
  | ProjectionStore.ProjectionStoreV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | CheckpointService.CheckpointServiceV2
> = Layer.effect(
  ThreadRetentionService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig.ServerConfig;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const nativeHistory = yield* NativeHistoryDeletion.NativeHistoryDeletion;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const maybeFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const maybePath = yield* Effect.serviceOption(Path.Path);
    const prunedItemsPubSub = yield* PubSub.unbounded<ThreadRetentionPrunedItemsEvent>();

    const streamPrunedItems: Stream.Stream<ThreadRetentionPrunedItemsEvent> = Stream.unwrap(
      PubSub.subscribe(prunedItemsPubSub).pipe(Effect.map(Stream.fromSubscription)),
    );

    const pruneArchivedWorkItems: ThreadRetentionServiceShape["pruneArchivedWorkItems"] = Effect.fn(
      "ThreadRetentionService.pruneArchivedWorkItems",
    )(
      function* (input) {
        if (input.runIds.length === 0) {
          return { deletedItemCount: 0, deletedNodeCount: 0 };
        }
        const types = prunableWorkItemTypes(input.keepPlanItems);
        const deletedItemIds: string[] = [];
        let deletedItemCount = 0;
        let deletedNodeCount = 0;

        while (true) {
          const batchIds = yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{ readonly turn_item_id: string }>`
                SELECT turn_item_id
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${input.threadId}
                  AND ${sql.in("run_id", input.runIds)}
                  AND ${sql.in("type", types)}
                LIMIT ${PRUNE_BATCH_SIZE}
              `;
              if (rows.length === 0) return [] as ReadonlyArray<string>;
              const itemIds = rows.map((row) => row.turn_item_id);
              yield* sql`
                DELETE FROM orchestration_v2_turn_item_positions
                WHERE thread_id = ${input.threadId}
                  AND ${sql.in("turn_item_id", itemIds)}
              `;
              yield* sql`
                DELETE FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${input.threadId}
                  AND ${sql.in("turn_item_id", itemIds)}
              `;
              return itemIds;
            }),
          );
          if (batchIds.length > 0) {
            deletedItemIds.push(...batchIds);
            deletedItemCount += batchIds.length;
          }
          if (batchIds.length < PRUNE_BATCH_SIZE) break;
          yield* Effect.yieldNow;
        }

        // Remove completed non-root leaf nodes no longer referenced by kept conversation items.
        while (true) {
          const batchNodes = yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{ readonly node_id: string }>`
                SELECT node.node_id
                FROM orchestration_v2_projection_nodes AS node
                WHERE node.thread_id = ${input.threadId}
                  AND ${sql.in("node.run_id", input.runIds)}
                  AND node.node_id <> node.root_node_id
                  AND node.status = 'completed'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = node.thread_id AND item.node_id = node.node_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages AS msg
                    WHERE msg.thread_id = node.thread_id AND msg.node_id = node.node_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_checkpoints AS ckpt
                    WHERE ckpt.thread_id = node.thread_id AND ckpt.node_id = node.node_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents AS sub
                    WHERE sub.thread_id = node.thread_id
                      AND (sub.subagent_id = node.node_id OR sub.parent_node_id = node.node_id)
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runtime_requests AS req
                    WHERE req.thread_id = node.thread_id AND req.node_id = node.node_id
                  )
                LIMIT ${PRUNE_BATCH_SIZE}
              `;
              if (rows.length === 0) return 0;
              const nodeIds = rows.map((row) => row.node_id);
              yield* sql`
                DELETE FROM orchestration_v2_projection_nodes
                WHERE thread_id = ${input.threadId}
                  AND ${sql.in("node_id", nodeIds)}
              `;
              return nodeIds.length;
            }),
          );
          deletedNodeCount += batchNodes;
          if (batchNodes < PRUNE_BATCH_SIZE) break;
          yield* Effect.yieldNow;
        }

        if (deletedItemIds.length > 0) {
          yield* PubSub.publish(prunedItemsPubSub, {
            threadId: input.threadId,
            itemIds: deletedItemIds,
          });
        }

        if (deletedItemCount > 0 || deletedNodeCount > 0) {
          // Reclaim freed pages incrementally when auto_vacuum=INCREMENTAL is active.
          yield* sql`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`.pipe(Effect.ignore);
        }

        return { deletedItemCount, deletedNodeCount };
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ThreadRetentionError({
                operation: "prune archived work items",
                threadId: input.threadId,
                cause,
              }),
          ),
        ),
    );

    const reconcileThreadRetention: ThreadRetentionServiceShape["reconcileThreadRetention"] =
      Effect.fn("ThreadRetentionService.reconcileThreadRetention")(
        function* (threadId, options) {
          const readPolicy = options?.readPolicy ?? readContextPolicySync;
          const policy = readPolicy(config.stateDir).rollover;
          if (!policy.enabled) {
            return { prunedNativeCoreCount: 0, deletedWorkItemCount: 0, deletedNodeCount: 0 };
          }

          const records = yield* projections.getThreadRecords(
            threadId,
            ["runs", "messages", "providerThreads", "turnItems", "checkpoints", "checkpointScopes"],
            {},
          );
          if (records.thread.deletedAt !== null) {
            return { prunedNativeCoreCount: 0, deletedWorkItemCount: 0, deletedNodeCount: 0 };
          }
          const hasLiveRun = records.runs.some(
            (run) =>
              run.status === "preparing" ||
              run.status === "starting" ||
              run.status === "running" ||
              run.status === "waiting",
          );
          if (hasLiveRun) {
            return { prunedNativeCoreCount: 0, deletedWorkItemCount: 0, deletedNodeCount: 0 };
          }

          const activeCore = records.providerThreads.find(
            (pt) => pt.id === records.thread.activeProviderThreadId,
          );
          let activeProviderSupportsRollback = false;
          if (activeCore && activeCore.driver !== "antigravity") {
            const caps = yield* adapters.get(activeCore.providerInstanceId).pipe(
              Effect.flatMap((adapter) => adapter.getCapabilities()),
              Effect.orElseSucceed(() => null),
            );
            activeProviderSupportsRollback =
              caps !== null &&
              caps.checkpointing.providerCanRollbackConversation &&
              caps.threads.canRollbackThread;
          }

          // Protect all runs when a child fork still has a pending context transfer from this thread.
          const pendingTransfers = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM orchestration_v2_projection_context_transfers
          WHERE source_thread_id = ${threadId}
            AND status = 'pending'
        `.pipe(Effect.orElseSucceed(() => [{ cnt: 0 }]));
          const hasPendingForkTransfer = (pendingTransfers[0]?.cnt ?? 0) > 0;
          const protectedForkRunIds = hasPendingForkTransfer
            ? new Set(records.runs.map((run) => run.id))
            : new Set<RunId>();

          const plan = planThreadRetention({
            activeProviderThreadId: records.thread.activeProviderThreadId,
            activeProviderSupportsRollback,
            policy,
            providerThreads: records.providerThreads,
            runs: records.runs,
            messages: records.messages,
            turnItems: records.turnItems,
            checkpoints: records.checkpoints,
            protectedForkRunIds,
          });

          let prunedNativeCoreCount = 0;
          const prunedCoreIds = new Set<string>();
          for (const retired of plan.retiredCoresToDeleteNative) {
            const nativeId = retired.nativeThreadRef?.nativeId;
            if (!nativeId) continue;
            const measuredBeforeDelete =
              Option.isSome(maybeFileSystem) && Option.isSome(maybePath)
                ? yield* measureNativeCoreStorage({
                    driver: retired.driver,
                    nativeId,
                    stateDir: config.stateDir,
                  }).pipe(
                    Effect.provideService(FileSystem.FileSystem, maybeFileSystem.value),
                    Effect.provideService(Path.Path, maybePath.value),
                    Effect.orElseSucceed(() => ({ bytes: null, fileCount: 0 })),
                  )
                : { bytes: null, fileCount: 0 };
            const deleted = yield* nativeHistory
              .removeRetiredNativeSession({
                threadId,
                providerInstanceId: retired.providerInstanceId,
                driver: retired.driver,
                nativeId,
                ...(retired.nativeMetadata?.observedHistory?.profile
                  ? { historyProfile: retired.nativeMetadata.observedHistory.profile }
                  : {}),
              })
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("retired native session deletion skipped", {
                    threadId,
                    providerThreadId: retired.id,
                    cause,
                  }),
                ),
                Effect.orElseSucceed(() => false),
              );
            if (deleted) {
              prunedNativeCoreCount += 1;
              prunedCoreIds.add(retired.id);
              const now = yield* DateTime.now;
              yield* orchestrator
                .updateProviderThreadRolloverState({
                  threadId,
                  providerThreadId: retired.id,
                  pendingRollover: false,
                  nativeHistoryPrunedAt: now,
                  ...(measuredBeforeDelete.bytes !== null
                    ? { freedNativeBytes: measuredBeforeDelete.bytes }
                    : {}),
                })
                .pipe(Effect.ignore);
            }
          }

          // Best-effort cleanup of hidden git checkpoint refs belonging to freshly pruned cores.
          if (prunedCoreIds.size > 0) {
            const prunedRunIds = new Set(
              records.runs
                .filter(
                  (run) => run.providerThreadId !== null && prunedCoreIds.has(run.providerThreadId),
                )
                .map((run) => run.id),
            );
            for (const scope of records.checkpointScopes) {
              const stale = records.checkpoints.filter(
                (ckpt) =>
                  ckpt.scopeId === scope.id &&
                  ckpt.status === "ready" &&
                  ckpt.runId !== null &&
                  prunedRunIds.has(ckpt.runId),
              );
              if (stale.length > 0) {
                yield* checkpoints
                  .deleteStaleRefs({ scope, checkpoints: stale })
                  .pipe(Effect.ignore);
              }
            }
          }

          const prunedWork =
            plan.runIdsToPruneWorkItems.length > 0
              ? yield* pruneArchivedWorkItems({
                  threadId,
                  runIds: plan.runIdsToPruneWorkItems,
                  keepPlanItems: policy.keepPlanItems,
                })
              : { deletedItemCount: 0, deletedNodeCount: 0 };

          return {
            prunedNativeCoreCount,
            deletedWorkItemCount: prunedWork.deletedItemCount,
            deletedNodeCount: prunedWork.deletedNodeCount,
          };
        },
        (effect, threadId) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ThreadRetentionError({
                  operation: "reconcile thread retention",
                  threadId,
                  cause,
                }),
            ),
          ),
      );

    return ThreadRetentionService.of({
      streamPrunedItems,
      pruneArchivedWorkItems,
      reconcileThreadRetention,
    });
  }),
);
