/**
 * Custom thread-retention planner and pruner wired in `custom/runtimeLayerCustom.ts`, called by
 * `ContextRolloverService.ts` after runs, `ThreadSessionMetricsQuery.ts` for live metrics, and
 * `translation/ThreadTranslation.ts` via `streamPrunedItems` to keep translation caches aligned.
 * Deletes retired native provider histories, stale checkpoint refs, and cold SQLite work items.
 */
import type * as C from "@t3tools/contracts";
import { isCompactionCommandMessage } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  readContextPolicySync,
  type ContextPolicyConfig,
  type ContextRolloverPolicy,
} from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as CheckpointService from "./CheckpointService.ts";
import { measureNativeCoreStorageSync } from "./NativeCoreStorage.ts";
import * as NativeHistoryDeletion from "./NativeHistoryDeletion.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

type PT = C.OrchestrationV2ProviderThread;
type Run = C.OrchestrationV2Run;
type Item = C.OrchestrationV2TurnItem;
type PruneInput = {
  readonly threadId: C.ThreadId;
  readonly runIds: ReadonlyArray<C.RunId>;
  readonly keepPlanItems: boolean;
};
type ReconcileOpts = {
  readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig;
};

const PRUNABLE_WORK = [
  "dynamic_tool",
  "command_execution",
  "reasoning",
  "file_change",
  "file_search",
  "web_search",
  "todo_list",
  "subagent",
] as const;

export const prunableWorkItemTypes = (keepPlanItems: boolean): ReadonlyArray<string> =>
  keepPlanItems ? PRUNABLE_WORK : [...PRUNABLE_WORK, "proposed_plan"];

// Antigravity is force-excluded from conversation rollback even if adapter capability flags report support.
export const resolveActiveProviderSupportsRollback = (
  adapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"],
  activeCore: Pick<PT, "driver" | "providerInstanceId"> | undefined,
): Effect.Effect<boolean> =>
  !activeCore || activeCore.driver === "antigravity"
    ? Effect.succeed(false)
    : adapters.get(activeCore.providerInstanceId).pipe(
        Effect.flatMap((a) => a.getCapabilities()),
        Effect.map(
          (c) => c.checkpointing.providerCanRollbackConversation && c.threads.canRollbackThread,
        ),
        Effect.orElseSucceed(() => false),
      );

export function countCoreCompactions(input: {
  readonly providerThreadId: C.ProviderThreadId;
  readonly runs: ReadonlyArray<Pick<Run, "id" | "providerThreadId" | "status">>;
  readonly turnItems: ReadonlyArray<Pick<Item, "type" | "status" | "runId" | "providerThreadId">>;
}): number {
  const ptId = input.providerThreadId;
  const valid = new Set(
    input.runs
      .filter(
        (r) =>
          r.providerThreadId === ptId && r.status !== "rolled_back" && r.status !== "cancelled",
      )
      .map((r) => r.id),
  );
  return input.turnItems.filter(
    (i) =>
      i.type === "compaction" &&
      i.status === "completed" &&
      (i.runId !== null ? valid.has(i.runId) : i.providerThreadId === ptId),
  ).length;
}

// Counts only formal user turns (excluding rollovers, scheduled tasks, compactions, and stale checkpoints)
// to anchor the rollback hot zone boundary in descending ordinal order.
export function listFormalRollbackableUserRuns(input: {
  readonly runs: ReadonlyArray<Run>;
  readonly messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<Item>;
  readonly checkpoints: ReadonlyArray<C.OrchestrationV2Checkpoint>;
}): ReadonlyArray<Run> {
  const msgById = new Map(input.messages.map((m) => [m.id, m]));
  const formalIds = new Set<C.RunId>(
    input.turnItems.flatMap((i) =>
      i.type === "user_message" &&
      i.runId !== null &&
      i.createdBy === "user" &&
      i.rolloverKind === undefined &&
      i.scheduledTaskId === undefined &&
      (i.inputIntent === "turn_start" || i.inputIntent === "queued_turn")
        ? [i.runId]
        : [],
    ),
  );
  const ckptRuns = new Set(
    input.checkpoints.flatMap((c) => (c.status !== "stale" && c.runId !== null ? [c.runId] : [])),
  );
  return input.runs
    .filter((r) => {
      if (
        r.status === "rolled_back" ||
        r.status === "cancelled" ||
        r.status === "queued" ||
        r.rolloverKind
      )
        return false;
      const m = msgById.get(r.userMessageId);
      if (
        !m ||
        m.createdBy !== "user" ||
        m.scheduledTaskId !== undefined ||
        m.rolloverKind !== undefined ||
        m.notification !== undefined ||
        isCompactionCommandMessage(m)
      )
        return false;
      if (formalIds.size > 0 && !formalIds.has(r.id)) return false;
      return (
        r.status !== "completed" ||
        ckptRuns.size === 0 ||
        ckptRuns.has(r.id) ||
        r.checkpointId !== null
      );
    })
    .toSorted((a, b) => b.ordinal - a.ordinal);
}

export function planThreadRetention(input: {
  readonly activeProviderThreadId: C.ProviderThreadId | null;
  readonly activeProviderSupportsRollback: boolean;
  readonly policy: ContextRolloverPolicy;
  readonly providerThreads: ReadonlyArray<PT>;
  readonly runs: ReadonlyArray<Run>;
  readonly messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<Item>;
  readonly checkpoints: ReadonlyArray<C.OrchestrationV2Checkpoint>;
  readonly protectedForkRunIds?: ReadonlySet<C.RunId>;
}) {
  const {
    activeProviderThreadId: activeId,
    activeProviderSupportsRollback: canRb,
    policy,
    providerThreads: pts,
    runs,
  } = input;
  const hotRuns = canRb
    ? listFormalRollbackableUserRuns(input).slice(0, policy.hotRollbackFormalTurns)
    : [];
  const hotZoneMinOrdinal = hotRuns.at(-1)?.ordinal ?? null;
  const protectedIds = new Set<C.ProviderThreadId>(activeId !== null ? [activeId] : []);
  const rootCores = pts.filter((pt) => pt.ownerNodeId === null);
  const retiredDesc = rootCores
    .filter((pt) => pt.id !== activeId && pt.firstRunOrdinal !== null)
    .toSorted(
      (a, b) =>
        (b.lastRunOrdinal ?? b.firstRunOrdinal ?? 0) - (a.lastRunOrdinal ?? a.firstRunOrdinal ?? 0),
    );

  if (canRb && policy.maxRetainedRetiredCores > 0) {
    const hotCores = new Set(
      hotRuns.flatMap((r) =>
        r.providerThreadId && r.providerThreadId !== activeId ? [r.providerThreadId] : [],
      ),
    );
    let kept = 0;
    for (const c of retiredDesc) {
      if (kept >= policy.maxRetainedRetiredCores) break;
      if (hotCores.has(c.id) || (kept === 0 && hotRuns.length < policy.hotRollbackFormalTurns)) {
        protectedIds.add(c.id);
        kept += 1;
      }
    }
  }

  const activeCore = rootCores.find((pt) => pt.id === activeId);
  // Never prune retired native histories until the active core completes a non-summary run; also protect
  // shared nativeIds across cores so duplicate refs cannot delete an active or hot-retained session.
  const activeConfirmed =
    activeCore !== undefined &&
    runs.some(
      (r) =>
        r.providerThreadId === activeCore.id &&
        r.status === "completed" &&
        r.rolloverKind !== "summary_request",
    );
  const protectedNative = new Set(
    pts.flatMap((pt) =>
      protectedIds.has(pt.id) && pt.nativeThreadRef?.nativeId ? [pt.nativeThreadRef.nativeId] : [],
    ),
  );
  const seenDel = new Set<string>();
  const retiredCoresToDeleteNative = activeConfirmed
    ? retiredDesc.filter((pt) => {
        const nid = pt.nativeThreadRef?.nativeId;
        if (
          !nid ||
          protectedIds.has(pt.id) ||
          pt.nativeHistoryPrunedAt != null ||
          protectedNative.has(nid) ||
          seenDel.has(nid)
        )
          return false;
        seenDel.add(nid);
        return true;
      })
    : [];

  const forkRuns = input.protectedForkRunIds ?? new Set<C.RunId>();
  let runIdsToPruneWorkItems: C.RunId[] = [];
  if (policy.pruneWorkItemsOutsideHotZone) {
    const runById = new Map(runs.map((r) => [r.id, r]));
    const maxCompactOrd = (coreFilter: C.ProviderThreadId | null) =>
      input.turnItems.reduce((max, i) => {
        const r =
          i.type === "compaction" && i.status === "completed" && i.runId !== null
            ? runById.get(i.runId)
            : undefined;
        return r && (coreFilter === null || r.providerThreadId === coreFilter)
          ? Math.max(max, r.ordinal)
          : max;
      }, 0);
    // Rollback-capable threads prune work items strictly below hotZoneMinOrdinal and up to the latest
    // compaction/rollover boundary; non-rollback threads prune superseded cores and pre-compaction turns.
    if (canRb && hotZoneMinOrdinal !== null) {
      const bound = runs.reduce(
        (max, r) =>
          r.status === "completed" && (r.rolloverKind === "anchor" || r.freshContext)
            ? Math.max(max, r.ordinal)
            : max,
        maxCompactOrd(null),
      );
      if (bound > 0)
        runIdsToPruneWorkItems = runs
          .filter(
            (r) =>
              r.status === "completed" &&
              r.ordinal < hotZoneMinOrdinal &&
              r.ordinal <= bound &&
              !forkRuns.has(r.id),
          )
          .map((r) => r.id);
    } else if (!canRb && activeId !== null) {
      const activeCompact = maxCompactOrd(activeId);
      runIdsToPruneWorkItems = runs
        .filter(
          (r) =>
            r.status === "completed" &&
            !forkRuns.has(r.id) &&
            ((activeConfirmed && r.providerThreadId !== null && r.providerThreadId !== activeId) ||
              (r.providerThreadId === activeId && activeCompact > 0 && r.ordinal < activeCompact)),
        )
        .map((r) => r.id);
    }
  }
  return {
    hotFormalRunIds: hotRuns.map((r) => r.id),
    hotZoneMinOrdinal,
    protectedProviderThreadIds: protectedIds as ReadonlySet<C.ProviderThreadId>,
    retiredCoresToDeleteNative,
    runIdsToPruneWorkItems,
  };
}

const BATCH = 50;
const LIVE_RUNS = new Set(["preparing", "starting", "running", "waiting"]);
const EMPTY_RECONCILE = { prunedNativeCoreCount: 0, deletedWorkItemCount: 0, deletedNodeCount: 0 };

export class ThreadRetentionError extends Schema.TaggedError<ThreadRetentionError>()(
  "ThreadRetentionError",
  {
    operation: Schema.String,
    threadId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ThreadRetentionPrunedItemsEvent {
  readonly threadId: C.ThreadId;
  readonly itemIds: ReadonlyArray<string>;
}

export class ThreadRetentionService extends Context.Service<
  ThreadRetentionService,
  {
    readonly streamPrunedItems: Stream.Stream<ThreadRetentionPrunedItemsEvent>;
    readonly pruneArchivedWorkItems: (
      input: PruneInput,
    ) => Effect.Effect<
      { readonly deletedItemCount: number; readonly deletedNodeCount: number },
      ThreadRetentionError
    >;
    readonly reconcileThreadRetention: (
      threadId: C.ThreadId,
      options?: ReconcileOpts,
    ) => Effect.Effect<typeof EMPTY_RECONCILE, ThreadRetentionError>;
  }
>()("t3/orchestration-v2/ThreadRetentionService") {}

export const layer = Layer.effect(
  ThreadRetentionService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig.ServerConfig;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const nativeHistory = yield* NativeHistoryDeletion.NativeHistoryDeletion;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const prunedPubSub = yield* PubSub.unbounded<ThreadRetentionPrunedItemsEvent>();

    const wrapErr =
      (operation: string, threadId: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.mapError(
          effect,
          (cause) => new ThreadRetentionError({ operation, threadId, cause }),
        );

    // Chunk SQLite deletes (50 rows/tx) with Effect.yieldNow to avoid starving concurrent orchestration queries.
    const deleteBatches = Effect.fn("ThreadRetentionService.runPruneBatches")(function* <E>(
      selectIds: () => Effect.Effect<ReadonlyArray<string>, E>,
      removeIds: (ids: ReadonlyArray<string>) => Effect.Effect<unknown, E>,
    ) {
      let total = 0;
      for (;;) {
        const count = yield* sql.withTransaction(
          Effect.gen(function* () {
            const ids = yield* selectIds();
            if (ids.length === 0) return 0;
            yield* removeIds(ids);
            return ids.length;
          }),
        );
        total += count;
        if (count < BATCH) return total;
        yield* Effect.yieldNow;
      }
    });

    const pruneArchivedWorkItems = Effect.fn("ThreadRetentionService.pruneArchivedWorkItems")(
      function* ({ threadId, runIds, keepPlanItems }: PruneInput) {
        if (runIds.length === 0) return { deletedItemCount: 0, deletedNodeCount: 0 };
        const types = prunableWorkItemTypes(keepPlanItems);
        const deletedIds: string[] = [];

        const deletedItemCount = yield* deleteBatches(
          () =>
            sql<{ readonly id: string }>`
              SELECT turn_item_id AS id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND ${sql.in("run_id", runIds)} AND ${sql.in("type", types)}
              LIMIT ${BATCH}
            `.pipe(Effect.map((rs) => rs.map((r) => r.id))),
          (ids) =>
            Effect.gen(function* () {
              yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND ${sql.in("turn_item_id", ids)}`;
              yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND ${sql.in("turn_item_id", ids)}`;
              deletedIds.push(...ids);
            }),
        );

        const deletedNodeCount = yield* deleteBatches(
          () =>
            sql<{ readonly id: string }>`
              SELECT node.node_id AS id FROM orchestration_v2_projection_nodes AS node
              WHERE node.thread_id = ${threadId} AND ${sql.in("node.run_id", runIds)}
                AND node.node_id <> node.root_node_id AND node.status = 'completed'
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items AS i WHERE i.thread_id = node.thread_id AND i.node_id = node.node_id)
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages AS m WHERE m.thread_id = node.thread_id AND m.node_id = node.node_id)
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_checkpoints AS c WHERE c.thread_id = node.thread_id AND c.node_id = node.node_id)
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents AS s WHERE s.thread_id = node.thread_id AND (s.subagent_id = node.node_id OR s.parent_node_id = node.node_id))
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests AS r WHERE r.thread_id = node.thread_id AND r.node_id = node.node_id)
              LIMIT ${BATCH}
            `.pipe(Effect.map((rs) => rs.map((r) => r.id))),
          (ids) =>
            sql`DELETE FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId} AND ${sql.in("node_id", ids)}`,
        );

        if (deletedIds.length > 0)
          yield* PubSub.publish(prunedPubSub, { threadId, itemIds: deletedIds });
        if (deletedItemCount > 0 || deletedNodeCount > 0)
          yield* sql`PRAGMA incremental_vacuum(64)`.pipe(Effect.ignore);
        return { deletedItemCount, deletedNodeCount };
      },
      (effect, { threadId }) => wrapErr("prune archived work items", threadId)(effect),
    );

    const reconcileThreadRetention = Effect.fn("ThreadRetentionService.reconcileThreadRetention")(
      function* (threadId: C.ThreadId, options?: ReconcileOpts) {
        const policy = (options?.readPolicy ?? readContextPolicySync)(config.stateDir).rollover;
        if (!policy.enabled) return EMPTY_RECONCILE;
        const rec = yield* projections.getThreadRecords(
          threadId,
          ["runs", "messages", "providerThreads", "turnItems", "checkpoints", "checkpointScopes"],
          {},
        );
        if (rec.thread.deletedAt !== null || rec.runs.some((r) => LIVE_RUNS.has(r.status)))
          return EMPTY_RECONCILE;
        const activeCore = rec.providerThreads.find(
          (pt) => pt.id === rec.thread.activeProviderThreadId,
        );
        const canRb = yield* resolveActiveProviderSupportsRollback(adapters, activeCore);
        // Pending context transfers protect all runs from work-item pruning until the handoff completes.
        const pendingTransfers = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_context_transfers WHERE source_thread_id = ${threadId} AND status = 'pending'
        `.pipe(Effect.orElseSucceed(() => [{ cnt: 0 }]));
        const plan = planThreadRetention({
          activeProviderThreadId: rec.thread.activeProviderThreadId,
          activeProviderSupportsRollback: canRb,
          policy,
          ...rec,
          protectedForkRunIds:
            (pendingTransfers[0]?.cnt ?? 0) > 0
              ? new Set(rec.runs.map((r) => r.id))
              : new Set<C.RunId>(),
        });

        let prunedNativeCoreCount = 0;
        const prunedCoreIds = new Set<string>();
        for (const retired of plan.retiredCoresToDeleteNative) {
          const nativeId = retired.nativeThreadRef?.nativeId;
          if (!nativeId) continue;
          const measured = measureNativeCoreStorageSync({
            driver: retired.driver,
            nativeId,
            stateDir: config.stateDir,
          });
          const profile = retired.nativeMetadata?.observedHistory?.profile;
          const deleted = yield* nativeHistory
            .removeRetiredNativeSession({
              threadId,
              providerInstanceId: retired.providerInstanceId,
              driver: retired.driver,
              nativeId,
              ...(profile ? { historyProfile: profile } : {}),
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
          if (!deleted) continue;
          prunedNativeCoreCount += 1;
          prunedCoreIds.add(retired.id);
          yield* orchestrator
            .updateProviderThreadRolloverState({
              threadId,
              providerThreadId: retired.id,
              pendingRollover: false,
              nativeHistoryPrunedAt: yield* DateTime.now,
              ...(measured.bytes !== null ? { freedNativeBytes: measured.bytes } : {}),
            })
            .pipe(Effect.ignore);
        }

        if (prunedCoreIds.size > 0) {
          const prunedRunIds = new Set(
            rec.runs.flatMap((r) =>
              r.providerThreadId && prunedCoreIds.has(r.providerThreadId) ? [r.id] : [],
            ),
          );
          for (const scope of rec.checkpointScopes) {
            const stale = rec.checkpoints.filter(
              (c) =>
                c.scopeId === scope.id &&
                c.status === "ready" &&
                c.runId !== null &&
                prunedRunIds.has(c.runId),
            );
            if (stale.length > 0)
              yield* checkpoints.deleteStaleRefs({ scope, checkpoints: stale }).pipe(Effect.ignore);
          }
        }

        const work =
          plan.runIdsToPruneWorkItems.length > 0
            ? yield* pruneArchivedWorkItems({
                threadId,
                runIds: plan.runIdsToPruneWorkItems,
                keepPlanItems: policy.keepPlanItems,
              })
            : { deletedItemCount: 0, deletedNodeCount: 0 };
        return {
          prunedNativeCoreCount,
          deletedWorkItemCount: work.deletedItemCount,
          deletedNodeCount: work.deletedNodeCount,
        };
      },
      (effect, threadId) => wrapErr("reconcile thread retention", threadId)(effect),
    );

    return ThreadRetentionService.of({
      streamPrunedItems: Stream.unwrap(
        PubSub.subscribe(prunedPubSub).pipe(Effect.map(Stream.fromSubscription)),
      ),
      pruneArchivedWorkItems,
      reconcileThreadRetention,
    });
  }),
);
