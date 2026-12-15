/**
 * Custom read-model query wired in `custom/runtimeLayerCustom.ts` and served by `custom/wsCustom.ts`.
 * Aggregates per-thread provider core lifecycle, hot-rollback turn counts, disk usage from
 * `NativeCoreStorage.ts`, and SQLite payload sizes across messages and prunable work items
 * using the same `ThreadRetentionService.planThreadRetention` rules as background pruning.
 */
import type * as C from "@t3tools/contracts";
import {
  isCanonicalRootProviderCore,
  OrchestrationV2GetThreadSessionMetricsError as MetricsErr,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { readContextPolicySync } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { measureNativeCoreStorageSync, toNonNeg as nn } from "./NativeCoreStorage.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Retention from "./ThreadRetentionService.ts";

export class ThreadSessionMetricsQuery extends Context.Reference<{
  readonly getThreadSessionMetrics: (
    input: C.OrchestrationV2GetThreadSessionMetricsInput,
  ) => Effect.Effect<C.OrchestrationV2GetThreadSessionMetricsResult, MetricsErr>;
}>("t3/orchestration-v2/ThreadSessionMetricsQuery", {
  defaultValue: () => ({
    getThreadSessionMetrics: ({ threadId }) =>
      Effect.fail(
        new MetricsErr({ threadId, cause: "ThreadSessionMetricsQuery is not configured." }),
      ),
  }),
}) {}

const preview = (text: string) => {
  const s = text.replace(/\s+/gu, " ").trim();
  return s.length <= 64 ? s : `${s.slice(0, 61)}...`;
};

export const layer = Layer.effect(
  ThreadSessionMetricsQuery,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig.ServerConfig;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;

    return {
      getThreadSessionMetrics: Effect.fn("ThreadSessionMetricsQuery.getThreadSessionMetrics")(
        function* ({ threadId }) {
          const policy = readContextPolicySync(config.stateDir).rollover;
          const rec = yield* projections.getThreadRecords(
            threadId,
            ["runs", "messages", "providerThreads", "turnItems", "checkpoints"],
            {},
          );
          const activeId = rec.thread.activeProviderThreadId;
          const activeCore = rec.providerThreads.find((pt) => pt.id === activeId);
          const canRb = yield* Retention.resolveActiveProviderSupportsRollback(
            adapters,
            activeCore,
          );
          const rootCores = rec.providerThreads
            .filter((pt) => isCanonicalRootProviderCore(pt, activeId))
            .toSorted(
              (a, b) =>
                (a.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER) -
                  (b.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER) ||
                DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
            );
          const coreById = new Map(rootCores.map((c) => [c.id, c]));
          const idxById = new Map(rootCores.map((c, i) => [c.id, i + 1]));
          const plan = Retention.planThreadRetention({
            activeProviderThreadId: activeId,
            activeProviderSupportsRollback: canRb,
            policy,
            ...rec,
          });
          const msgById = new Map(rec.messages.map((m) => [m.id, m]));
          const instId = rec.thread.modelSelection.instanceId;
          const hotZoneTurns = (canRb ? Retention.listFormalRollbackableUserRuns(rec) : [])
            .slice(0, policy.hotRollbackFormalTurns)
            .filter((r) => {
              const c = r.providerThreadId ? coreById.get(r.providerThreadId) : undefined;
              return (
                c !== undefined &&
                c.nativeHistoryPrunedAt == null &&
                c.status !== "closed" &&
                c.providerInstanceId === instId
              );
            })
            .map((r) => ({
              runId: r.id,
              ordinal: r.ordinal,
              providerThreadId: r.providerThreadId,
              coreIndex: r.providerThreadId ? (idxById.get(r.providerThreadId) ?? null) : null,
              userMessagePreview: r.userMessageId
                ? preview(msgById.get(r.userMessageId)?.text ?? "")
                : "",
            }));

          const modelByCore = new Map<C.ProviderThreadId, string>();
          for (const r of rec.runs)
            if (r.providerThreadId && r.status !== "rolled_back")
              modelByCore.set(r.providerThreadId, r.modelSelection.model);

          const coresAsc = rootCores.map((c) => {
            const [isActive, isPruned] = [c.id === activeId, c.nativeHistoryPrunedAt != null];
            const status = isActive
              ? ("active" as const)
              : isPruned
                ? ("pruned" as const)
                : plan.protectedProviderThreadIds.has(c.id)
                  ? ("hot_retained" as const)
                  : ("retired" as const);
            const nid = c.nativeThreadRef?.nativeId ?? null;
            const m = isPruned
              ? { bytes: 0, fileCount: 0 }
              : measureNativeCoreStorageSync({
                  driver: c.driver,
                  nativeId: nid,
                  stateDir: config.stateDir,
                });
            return {
              providerThreadId: c.id,
              coreIndex: idxById.get(c.id)!,
              driver: c.driver,
              model: modelByCore.get(c.id) ?? (isActive ? rec.thread.modelSelection.model : null),
              nativeSessionId: nid,
              status,
              pendingRollover: c.pendingRollover === true,
              firstRunOrdinal: c.firstRunOrdinal,
              lastRunOrdinal: c.lastRunOrdinal,
              compactionCount: Retention.countCoreCompactions({
                providerThreadId: c.id,
                runs: rec.runs,
                turnItems: rec.turnItems,
              }),
              createdAt: c.createdAt,
              nativeHistoryPrunedAt: c.nativeHistoryPrunedAt ?? null,
              nativeStorageBytes: m.bytes === null ? null : nn(m.bytes),
              nativeFileCount: nn(m.fileCount),
              freedNativeBytes: c.freedNativeBytes == null ? null : nn(c.freedNativeBytes),
              rollbackable:
                !isPruned && c.status !== "closed" && canRb && c.providerInstanceId === instId,
            };
          });

          // Estimate formal user turns remaining until the oldest hot_retained core falls out of the
          // hotRollbackFormalTurns window and becomes eligible for native history pruning.
          const oldestHot =
            canRb && policy.hotRollbackFormalTurns > 0
              ? coresAsc.find((c) => c.status === "hot_retained")
              : undefined;
          const oldestIdx = oldestHot
            ? hotZoneTurns.findIndex((t) => t.providerThreadId === oldestHot.providerThreadId)
            : -1;
          const rem = oldestIdx >= 0 ? policy.hotRollbackFormalTurns - oldestIdx : 0;

          const workTypes = Retention.prunableWorkItemTypes(policy.keepPlanItems);
          const [itemStats, msgStats, workRunRows] = yield* Effect.all([
            sql<{ readonly type: string; readonly cnt: number; readonly bytes: number }>`
              SELECT type, COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes
              FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} GROUP BY type
            `,
            sql<{ readonly bytes: number }>`
              SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes
              FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
            `,
            sql<{ readonly run_id: string }>`
              SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND run_id IS NOT NULL AND ${sql.in("type", workTypes)}
            `,
          ]);

          const workSet = new Set(workTypes);
          let [qaBytes, workItemBytes, workItemCount] = [Number(msgStats[0]?.bytes ?? 0), 0, 0];
          for (const row of itemStats) {
            if (workSet.has(row.type))
              [workItemBytes, workItemCount] = [
                workItemBytes + Number(row.bytes ?? 0),
                workItemCount + Number(row.cnt ?? 0),
              ];
            else qaBytes += Number(row.bytes ?? 0);
          }
          const sqliteTotalBytes = qaBytes + workItemBytes;
          const runsWithWork = new Set<C.RunId>(workRunRows.map((r) => r.run_id as C.RunId));
          const eligible = new Set<C.RunId>(plan.runIdsToPruneWorkItems);

          let [nativeBytes, activeCoreCount, retainedCoreCount, prunedCoreCount, freedNativeBytes] =
            [0, 0, 0, 0, 0];
          // Deduplicate native disk bytes by driver:nativeSessionId when multiple core records alias one session.
          const seenNative = new Set<string>();
          for (const c of coresAsc) {
            if (c.nativeStorageBytes !== null && c.status !== "pruned") {
              const key = c.nativeSessionId ? `${c.driver}:${c.nativeSessionId}` : null;
              if (!key || !seenNative.has(key)) {
                if (key) seenNative.add(key);
                nativeBytes += c.nativeStorageBytes;
              }
            }
            if (c.status === "active") activeCoreCount += 1;
            else if (c.status === "pruned")
              [prunedCoreCount, freedNativeBytes] = [
                prunedCoreCount + 1,
                freedNativeBytes + (c.freedNativeBytes ?? 0),
              ];
            else retainedCoreCount += 1;
          }

          return {
            threadId,
            measuredAt: yield* DateTime.now,
            pendingRollover: activeCore?.pendingRollover === true,
            rolloverEnabled: policy.enabled,
            hotRollbackFormalTurns: nn(policy.hotRollbackFormalTurns),
            activeProviderSupportsRollback: canRb,
            cores: coresAsc.toReversed(),
            hotZoneTurns,
            turnsUntilNextCoreRetire: oldestHot && rem > 0 ? rem : null,
            nextRetireCoreIndex: oldestHot && rem > 0 ? oldestHot.coreIndex : null,
            nextRetireCoreBytes: oldestHot && rem > 0 ? oldestHot.nativeStorageBytes : null,
            sqlite: {
              totalBytes: nn(sqliteTotalBytes),
              qaBytes: nn(qaBytes),
              qaRunCount: rec.runs.filter(
                (r) => r.status !== "rolled_back" && r.rolloverKind === undefined,
              ).length,
              workItemBytes: nn(workItemBytes),
              workItemCount: nn(workItemCount),
              prunedRunCount: rec.runs.filter(
                (r) =>
                  r.status === "completed" &&
                  r.rolloverKind === undefined &&
                  eligible.has(r.id) &&
                  !runsWithWork.has(r.id),
              ).length,
            },
            totals: {
              nativeBytes: nn(nativeBytes),
              sqliteBytes: nn(sqliteTotalBytes),
              totalBytes: nn(nativeBytes + sqliteTotalBytes),
              activeCoreCount,
              retainedCoreCount,
              prunedCoreCount,
              freedNativeBytes: nn(freedNativeBytes),
            },
          };
        },
        (effect, { threadId }) =>
          effect.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("failed to read thread session metrics", { threadId, cause }),
            ),
            Effect.mapError((cause) => new MetricsErr({ threadId, cause })),
          ),
      ),
    };
  }),
);
