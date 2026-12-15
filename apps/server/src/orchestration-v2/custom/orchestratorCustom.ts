import type {
  ContextCompactionAdvice,
  ContextMetricThresholds,
  OrchestrationV2DomainEvent,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { OrchestratorProjectionError, OrchestratorV2Error } from "../Orchestrator.ts";
import type * as ProjectionStore from "../ProjectionStore.ts";

export interface OrchestratorCustomMethods {
  readonly updateProviderThreadContextTelemetry: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly activeImageCount?: number;
    readonly activeImageBytes?: number;
    readonly effectiveLimitTokens?: number;
    readonly compactionAdvice?: ContextCompactionAdvice | null;
    readonly metricThresholds?: ContextMetricThresholds;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  readonly updateProviderThreadRolloverState: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly pendingRollover?: boolean;
    readonly nativeHistoryPrunedAt?: DateTime.Utc | null;
    readonly freedNativeBytes?: number | null;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  readonly releaseHeldRolloverRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly clearPendingRolloverOn?: ProviderThreadId;
    readonly restoreActiveProviderThreadId?: ProviderThreadId;
    readonly resumeNow?: boolean;
  }) => Effect.Effect<void, OrchestratorV2Error>;
}

const sameThresholds = (
  a: ContextMetricThresholds | undefined,
  b: ContextMetricThresholds | undefined,
) =>
  a === b ||
  (a != null &&
    b != null &&
    a.defaultLimitTokens === b.defaultLimitTokens &&
    a.tokenWarn === b.tokenWarn &&
    a.tokenDanger === b.tokenDanger &&
    a.imageCountWarn === b.imageCountWarn &&
    a.imageCountDanger === b.imageCountDanger &&
    a.imageBytesWarn === b.imageBytesWarn &&
    a.imageBytesDanger === b.imageBytesDanger &&
    a.cacheWarn === b.cacheWarn &&
    a.cacheDanger === b.cacheDanger &&
    a.speedWarn === b.speedWarn &&
    a.speedDanger === b.speedDanger &&
    a.quotaWarn === b.quotaWarn &&
    a.quotaDanger === b.quotaDanger);

export function makeOrchestratorCustomMethods<EW, ES>(deps: {
  readonly threadDispatch: {
    readonly withLock: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  };
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly writeSystemEvents: (
    events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
  ) => Effect.Effect<unknown, EW>;
  readonly startNextQueuedRun: (threadId: ThreadId) => Effect.Effect<unknown, ES>;
  readonly projectionError: (threadId: ThreadId, cause: unknown) => OrchestratorProjectionError;
}): OrchestratorCustomMethods {
  const {
    threadDispatch,
    projectionStore,
    writeSystemEvents,
    startNextQueuedRun,
    projectionError,
  } = deps;

  return {
    updateProviderThreadContextTelemetry: Effect.fn(
      "OrchestratorV2.updateProviderThreadContextTelemetry",
    )(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const records = yield* projectionStore
            .getThreadRecords(input.threadId, ["providerThreads", "providerTurns"], {
              providerThreadIds: [input.providerThreadId],
              providerTurnThreadIds: [input.providerThreadId],
              latestProviderTurnUsageOnly: true,
            })
            .pipe(Effect.mapError((cause) => projectionError(input.threadId, cause)));
          const providerThread = records.providerThreads.find(
            (candidate) => candidate.id === input.providerThreadId,
          );
          if (!providerThread) return;
          const latestTurnTokens = records.providerTurns
            .filter((turn) => turn.tokenUsage !== undefined)
            .map((turn) => turn.tokenUsage!)
            .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]?.usedTokens;
          const prev = providerThread.contextUsage;
          if (
            prev == null &&
            latestTurnTokens === undefined &&
            (input.activeImageCount ?? 0) === 0 &&
            input.compactionAdvice == null
          ) {
            return;
          }
          const nextUsage = {
            ...(prev ?? { usedTokens: latestTurnTokens ?? 0 }),
            ...(input.activeImageCount !== undefined
              ? { activeImageCount: input.activeImageCount }
              : {}),
            ...(input.activeImageBytes !== undefined
              ? { activeImageBytes: input.activeImageBytes }
              : {}),
            ...(input.effectiveLimitTokens !== undefined
              ? { effectiveLimitTokens: input.effectiveLimitTokens }
              : {}),
            ...(input.compactionAdvice !== undefined
              ? { compactionAdvice: input.compactionAdvice }
              : {}),
            ...(input.metricThresholds !== undefined
              ? { metricThresholds: input.metricThresholds }
              : {}),
          };
          const sameAdvice =
            prev?.compactionAdvice === nextUsage.compactionAdvice ||
            (prev?.compactionAdvice != null &&
              nextUsage.compactionAdvice != null &&
              prev.compactionAdvice.decision === nextUsage.compactionAdvice.decision &&
              prev.compactionAdvice.reason === nextUsage.compactionAdvice.reason &&
              prev.compactionAdvice.updatedAt === nextUsage.compactionAdvice.updatedAt);
          if (
            prev != null &&
            prev.activeImageCount === nextUsage.activeImageCount &&
            prev.activeImageBytes === nextUsage.activeImageBytes &&
            prev.effectiveLimitTokens === nextUsage.effectiveLimitTokens &&
            sameAdvice &&
            sameThresholds(prev.metricThresholds, nextUsage.metricThresholds)
          ) {
            return;
          }
          const now = yield* DateTime.now;
          yield* writeSystemEvents([
            {
              type: "provider-thread.updated",
              threadId: input.threadId,
              occurredAt: now,
              payload: { ...providerThread, contextUsage: nextUsage, updatedAt: now },
            },
          ]).pipe(Effect.mapError((cause) => projectionError(input.threadId, cause)));
        }),
      );
    }),

    updateProviderThreadRolloverState: Effect.fn(
      "OrchestratorV2.updateProviderThreadRolloverState",
    )(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const records = yield* projectionStore
            .getThreadRecords(input.threadId, ["providerThreads"], {
              providerThreadIds: [input.providerThreadId],
            })
            .pipe(Effect.mapError((cause) => projectionError(input.threadId, cause)));
          const providerThread = records.providerThreads.find(
            (candidate) => candidate.id === input.providerThreadId,
          );
          if (!providerThread) return;
          const nextPending =
            input.pendingRollover === undefined
              ? providerThread.pendingRollover
              : input.pendingRollover;
          const nextPrunedAt =
            input.nativeHistoryPrunedAt === undefined
              ? providerThread.nativeHistoryPrunedAt
              : input.nativeHistoryPrunedAt;
          const nextFreedBytes =
            input.freedNativeBytes === undefined
              ? providerThread.freedNativeBytes
              : input.freedNativeBytes === null
                ? null
                : Math.max(0, Math.round(input.freedNativeBytes));
          const isNonActiveCore = providerThread.id !== records.thread.activeProviderThreadId;
          const nextStatus =
            (nextPrunedAt != null || isNonActiveCore) &&
            providerThread.status !== "closed" &&
            providerThread.status !== "archived"
              ? ("archived" as const)
              : providerThread.status;
          if (
            providerThread.pendingRollover === nextPending &&
            providerThread.nativeHistoryPrunedAt === nextPrunedAt &&
            providerThread.freedNativeBytes === nextFreedBytes &&
            providerThread.status === nextStatus
          ) {
            return;
          }
          const now = yield* DateTime.now;
          yield* writeSystemEvents([
            {
              type: "provider-thread.updated",
              threadId: input.threadId,
              occurredAt: now,
              payload: {
                ...providerThread,
                status: nextStatus,
                ...(nextPending === undefined ? {} : { pendingRollover: nextPending }),
                ...(nextPrunedAt === undefined ? {} : { nativeHistoryPrunedAt: nextPrunedAt }),
                ...(nextFreedBytes === undefined ? {} : { freedNativeBytes: nextFreedBytes }),
                updatedAt: now,
              },
            },
          ]).pipe(Effect.mapError((cause) => projectionError(input.threadId, cause)));
        }),
      );
    }),

    releaseHeldRolloverRun: Effect.fn("OrchestratorV2.releaseHeldRolloverRun")(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const records = yield* projectionStore
            .getThreadRecords(input.threadId, ["runs", "providerThreads"], {})
            .pipe(Effect.mapError((cause) => projectionError(input.threadId, cause)));
          const now = yield* DateTime.now;
          const pendingEvents: Array<Omit<OrchestrationV2DomainEvent, "id">> = [];
          const heldRun = records.runs.find((candidate) => candidate.id === input.runId);
          if (heldRun && heldRun.status === "queued" && heldRun.queueHeld === true) {
            pendingEvents.push({
              type: "run.updated",
              threadId: input.threadId,
              runId: heldRun.id,
              providerInstanceId: heldRun.providerInstanceId,
              occurredAt: now,
              payload: { ...heldRun, queueHeld: false },
            });
          }
          if (input.clearPendingRolloverOn !== undefined) {
            const core = records.providerThreads.find(
              (candidate) => candidate.id === input.clearPendingRolloverOn,
            );
            const targetActiveId =
              input.restoreActiveProviderThreadId ?? records.thread.activeProviderThreadId;
            if (core && core.pendingRollover === true) {
              const status =
                core.id !== targetActiveId && core.status !== "closed" && core.status !== "archived"
                  ? ("archived" as const)
                  : core.status;
              pendingEvents.push({
                type: "provider-thread.updated",
                threadId: input.threadId,
                occurredAt: now,
                payload: { ...core, status, pendingRollover: false, updatedAt: now },
              });
            }
          }
          if (
            input.restoreActiveProviderThreadId !== undefined &&
            records.thread.activeProviderThreadId !== input.restoreActiveProviderThreadId
          ) {
            pendingEvents.push({
              type: "thread.metadata-updated",
              threadId: input.threadId,
              providerInstanceId: records.thread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...records.thread,
                activeProviderThreadId: input.restoreActiveProviderThreadId,
                updatedAt: now,
              },
            });
          }
          if (pendingEvents.length > 0) {
            yield* writeSystemEvents(pendingEvents).pipe(
              Effect.mapError((cause) => projectionError(input.threadId, cause)),
            );
          }
          if (input.resumeNow === true) {
            yield* startNextQueuedRun(input.threadId).pipe(Effect.ignore);
          }
        }),
      );
    }),
  };
}
