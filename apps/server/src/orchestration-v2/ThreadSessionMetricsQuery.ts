import {
  isCanonicalRootProviderCore,
  OrchestrationV2GetThreadSessionMetricsError,
  type OrchestrationV2GetThreadSessionMetricsInput,
  type OrchestrationV2GetThreadSessionMetricsResult,
  type OrchestrationV2HotZoneFormalTurn,
  type OrchestrationV2ThreadSessionCoreMetrics,
  type ProviderThreadId,
  type RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { readContextPolicySync } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { measureNativeCoreStorage } from "./NativeCoreStorage.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  countCoreCompactions,
  listFormalRollbackableUserRuns,
  planThreadRetention,
  prunableWorkItemTypes,
} from "./ThreadRetentionPlanner.ts";

export interface ThreadSessionMetricsQueryShape {
  readonly getThreadSessionMetrics: (
    input: OrchestrationV2GetThreadSessionMetricsInput,
  ) => Effect.Effect<
    OrchestrationV2GetThreadSessionMetricsResult,
    OrchestrationV2GetThreadSessionMetricsError
  >;
}

export class ThreadSessionMetricsQuery extends Context.Reference<ThreadSessionMetricsQueryShape>(
  "t3/orchestration-v2/ThreadSessionMetricsQuery",
  {
    defaultValue: () => ({
      getThreadSessionMetrics: (input) =>
        Effect.fail(
          new OrchestrationV2GetThreadSessionMetricsError({
            threadId: input.threadId,
            cause: "ThreadSessionMetricsQuery is not configured.",
          }),
        ),
    }),
  },
) {}

const toNonNeg = (value: number): number =>
  Math.max(0, Math.round(Number.isFinite(value) ? value : 0));

function previewText(text: string): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  return collapsed.length <= 64 ? collapsed : `${collapsed.slice(0, 61)}...`;
}

export const layer = Layer.effect(
  ThreadSessionMetricsQuery,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig.ServerConfig;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;

    const getThreadSessionMetrics: ThreadSessionMetricsQueryShape["getThreadSessionMetrics"] =
      Effect.fn("ThreadSessionMetricsQuery.getThreadSessionMetrics")(
        function* (input) {
          const policy = readContextPolicySync(config.stateDir).rollover;
          const records = yield* projections.getThreadRecords(
            input.threadId,
            ["runs", "messages", "providerThreads", "turnItems", "checkpoints"],
            {},
          );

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

          const rootCoresAsc = records.providerThreads
            .filter((pt) => isCanonicalRootProviderCore(pt, records.thread.activeProviderThreadId))
            .toSorted((a, b) => {
              const aOrd = a.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER;
              const bOrd = b.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER;
              if (aOrd !== bOrd) return aOrd - bOrd;
              return DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt);
            });
          const coreById = new Map(rootCoresAsc.map((core) => [core.id, core]));
          const coreIndexById = new Map<ProviderThreadId, number>();
          rootCoresAsc.forEach((core, idx) => {
            coreIndexById.set(core.id, idx + 1);
          });

          const plan = planThreadRetention({
            activeProviderThreadId: records.thread.activeProviderThreadId,
            activeProviderSupportsRollback,
            policy,
            providerThreads: records.providerThreads,
            runs: records.runs,
            messages: records.messages,
            turnItems: records.turnItems,
            checkpoints: records.checkpoints,
          });

          const formalRuns = activeProviderSupportsRollback
            ? listFormalRollbackableUserRuns({
                runs: records.runs,
                messages: records.messages,
                turnItems: records.turnItems,
                checkpoints: records.checkpoints,
              })
            : [];
          const hotFormalRuns = formalRuns.slice(0, policy.hotRollbackFormalTurns).filter((run) => {
            if (run.providerThreadId === null) return false;
            const core = coreById.get(run.providerThreadId);
            return (
              core !== undefined &&
              core.nativeHistoryPrunedAt == null &&
              core.status !== "closed" &&
              core.providerInstanceId === records.thread.modelSelection.instanceId
            );
          });
          const messageById = new Map(records.messages.map((msg) => [msg.id, msg]));
          const hotZoneTurns: Array<OrchestrationV2HotZoneFormalTurn> = hotFormalRuns.map((run) => {
            const userMsg = run.userMessageId ? messageById.get(run.userMessageId) : undefined;
            const coreIdx =
              run.providerThreadId !== null
                ? (coreIndexById.get(run.providerThreadId) ?? null)
                : null;
            return {
              runId: run.id,
              ordinal: run.ordinal,
              providerThreadId: run.providerThreadId,
              coreIndex: coreIdx,
              userMessagePreview: userMsg ? previewText(userMsg.text) : "",
            };
          });

          // Latest non-rolled-back model per core.
          const latestModelByCore = new Map<ProviderThreadId, string>();
          for (const run of records.runs) {
            if (run.providerThreadId !== null && run.status !== "rolled_back") {
              latestModelByCore.set(run.providerThreadId, run.modelSelection.model);
            }
          }

          const coreMetricsAsc: Array<OrchestrationV2ThreadSessionCoreMetrics> = [];
          for (const core of rootCoresAsc) {
            const coreIndex = coreIndexById.get(core.id)!;
            const isActive = core.id === records.thread.activeProviderThreadId;
            const isPruned = core.nativeHistoryPrunedAt != null;
            const isProtected = plan.protectedProviderThreadIds.has(core.id);
            const status = isActive
              ? ("active" as const)
              : isPruned
                ? ("pruned" as const)
                : isProtected
                  ? ("hot_retained" as const)
                  : ("retired" as const);
            const nativeSessionId = core.nativeThreadRef?.nativeId ?? null;
            const measurement = isPruned
              ? { bytes: 0, fileCount: 0 }
              : yield* measureNativeCoreStorage({
                  driver: core.driver,
                  nativeId: nativeSessionId,
                  stateDir: config.stateDir,
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, pathService),
                );
            const compactionCount = countCoreCompactions({
              providerThreadId: core.id,
              runs: records.runs,
              turnItems: records.turnItems,
            });
            const rollbackable =
              !isPruned &&
              core.status !== "closed" &&
              activeProviderSupportsRollback &&
              core.providerInstanceId === records.thread.modelSelection.instanceId;

            coreMetricsAsc.push({
              providerThreadId: core.id,
              coreIndex,
              driver: core.driver,
              model:
                latestModelByCore.get(core.id) ??
                (isActive ? records.thread.modelSelection.model : null),
              nativeSessionId,
              status,
              pendingRollover: core.pendingRollover === true,
              firstRunOrdinal: core.firstRunOrdinal,
              lastRunOrdinal: core.lastRunOrdinal,
              compactionCount: toNonNeg(compactionCount),
              createdAt: core.createdAt,
              nativeHistoryPrunedAt: core.nativeHistoryPrunedAt ?? null,
              nativeStorageBytes: measurement.bytes === null ? null : toNonNeg(measurement.bytes),
              nativeFileCount: toNonNeg(measurement.fileCount),
              freedNativeBytes:
                core.freedNativeBytes == null ? null : toNonNeg(core.freedNativeBytes),
              rollbackable,
            });
          }

          // Compute turns until the oldest retained retired core slides out of the hot zone.
          let turnsUntilNextCoreRetire: number | null = null;
          let nextRetireCoreIndex: number | null = null;
          let nextRetireCoreBytes: number | null = null;
          if (activeProviderSupportsRollback && policy.hotRollbackFormalTurns > 0) {
            const oldestHotRetained = coreMetricsAsc.find((core) => core.status === "hot_retained");
            if (oldestHotRetained) {
              const newestTurnIndex = hotZoneTurns.findIndex(
                (turn) => turn.providerThreadId === oldestHotRetained.providerThreadId,
              );
              if (newestTurnIndex >= 0) {
                const remaining = policy.hotRollbackFormalTurns - newestTurnIndex;
                if (remaining > 0) {
                  turnsUntilNextCoreRetire = remaining;
                  nextRetireCoreIndex = oldestHotRetained.coreIndex;
                  nextRetireCoreBytes = oldestHotRetained.nativeStorageBytes;
                }
              }
            }
          }

          // Measure SQLite storage breakdown for this thread directly from projection tables.
          const workTypes = prunableWorkItemTypes(policy.keepPlanItems);
          const itemStats = yield* sql<{
            readonly type: string;
            readonly cnt: number;
            readonly bytes: number;
          }>`
            SELECT
              type,
              COUNT(*) AS cnt,
              COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${input.threadId}
            GROUP BY type
          `;
          const msgStats = yield* sql<{ readonly bytes: number }>`
            SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes
            FROM orchestration_v2_projection_messages
            WHERE thread_id = ${input.threadId}
          `;
          const runIdsWithWorkRows = yield* sql<{ readonly run_id: string }>`
            SELECT DISTINCT run_id
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${input.threadId}
              AND run_id IS NOT NULL
              AND ${sql.in("type", workTypes)}
          `;

          const workTypeSet = new Set(workTypes);
          let qaItemBytes = 0;
          let workItemBytes = 0;
          let workItemCount = 0;
          for (const row of itemStats) {
            if (workTypeSet.has(row.type)) {
              workItemBytes += Number(row.bytes ?? 0);
              workItemCount += Number(row.cnt ?? 0);
            } else {
              qaItemBytes += Number(row.bytes ?? 0);
            }
          }
          const messageTableBytes = Number(msgStats[0]?.bytes ?? 0);
          const qaBytes = qaItemBytes + messageTableBytes;
          const sqliteTotalBytes = qaBytes + workItemBytes;

          const qaRunCount = records.runs.filter(
            (run) => run.status !== "rolled_back" && run.rolloverKind === undefined,
          ).length;

          const runsWithWork = new Set<RunId>(runIdsWithWorkRows.map((row) => row.run_id as RunId));
          const eligiblePrunedRuns = new Set<RunId>(plan.runIdsToPruneWorkItems);
          const prunedRunCount = records.runs.filter(
            (run) =>
              run.status === "completed" &&
              run.rolloverKind === undefined &&
              eligiblePrunedRuns.has(run.id) &&
              !runsWithWork.has(run.id),
          ).length;

          let nativeBytes = 0;
          const countedNativeIds = new Set<string>();
          let activeCoreCount = 0;
          let retainedCoreCount = 0;
          let prunedCoreCount = 0;
          let freedNativeBytes = 0;
          for (const core of coreMetricsAsc) {
            if (core.nativeStorageBytes !== null && core.status !== "pruned") {
              const dedupeKey =
                core.nativeSessionId !== null ? `${core.driver}:${core.nativeSessionId}` : null;
              if (dedupeKey === null || !countedNativeIds.has(dedupeKey)) {
                if (dedupeKey !== null) countedNativeIds.add(dedupeKey);
                nativeBytes += core.nativeStorageBytes;
              }
            }
            if (core.status === "active") activeCoreCount += 1;
            else if (core.status === "hot_retained" || core.status === "retired") {
              retainedCoreCount += 1;
            } else if (core.status === "pruned") {
              prunedCoreCount += 1;
              freedNativeBytes += core.freedNativeBytes ?? 0;
            }
          }

          const measuredAt = yield* DateTime.now;
          return {
            threadId: input.threadId,
            measuredAt,
            pendingRollover: activeCore?.pendingRollover === true,
            rolloverEnabled: policy.enabled,
            hotRollbackFormalTurns: toNonNeg(policy.hotRollbackFormalTurns),
            activeProviderSupportsRollback,
            cores: coreMetricsAsc.toReversed(),
            hotZoneTurns,
            turnsUntilNextCoreRetire,
            nextRetireCoreIndex,
            nextRetireCoreBytes,
            sqlite: {
              totalBytes: toNonNeg(sqliteTotalBytes),
              qaBytes: toNonNeg(qaBytes),
              qaRunCount: toNonNeg(qaRunCount),
              workItemBytes: toNonNeg(workItemBytes),
              workItemCount: toNonNeg(workItemCount),
              prunedRunCount: toNonNeg(prunedRunCount),
            },
            totals: {
              nativeBytes: toNonNeg(nativeBytes),
              sqliteBytes: toNonNeg(sqliteTotalBytes),
              totalBytes: toNonNeg(nativeBytes + sqliteTotalBytes),
              activeCoreCount: toNonNeg(activeCoreCount),
              retainedCoreCount: toNonNeg(retainedCoreCount),
              prunedCoreCount: toNonNeg(prunedCoreCount),
              freedNativeBytes: toNonNeg(freedNativeBytes),
            },
          };
        },
        (effect, input) =>
          effect.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("failed to read thread session metrics", {
                threadId: input.threadId,
                cause,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadSessionMetricsError({
                  threadId: input.threadId,
                  cause,
                }),
            ),
          ),
      );

    return { getThreadSessionMetrics };
  }),
);
