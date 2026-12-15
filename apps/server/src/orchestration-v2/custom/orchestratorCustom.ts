import {
  isCompactionCommandMessage,
  type CommandId,
  type ContextCompactionAdvice,
  type ContextMetricThresholds,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RolloverKind,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceId,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { readVerifiedGuestSource } from "../../translation/guest.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import type { OrchestratorProjectionError, OrchestratorV2Error } from "../Orchestrator.ts";
import type * as ProjectionStore from "../ProjectionStore.ts";
import { blocksCrossProviderHandoff } from "./orchestrationHooks.ts";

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

const shallowEqualRecord = (
  a: Readonly<Record<string, unknown>> | undefined,
  b: Readonly<Record<string, unknown>> | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};

export function rolloverKindField(kind: OrchestrationV2RolloverKind | undefined) {
  return kind === undefined ? {} : { rolloverKind: kind };
}

export function shouldTriggerContextRollover(input: {
  readonly blockedByRunOrSetup: boolean;
  readonly freshContext: boolean;
  readonly command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
  readonly dispatchText: string;
  readonly dispatchModeType: string;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly targetInstanceId: ProviderInstanceId;
}): boolean {
  const { command, activeProviderThread } = input;
  return (
    !input.blockedByRunOrSetup &&
    !input.freshContext &&
    command.rolloverKind === undefined &&
    command.createdBy === "user" &&
    command.scheduledTaskId === undefined &&
    !isCompactionCommandMessage({ role: "user", ...command }) &&
    !input.dispatchText.trim().startsWith("/") &&
    (input.dispatchModeType === "start_immediately" ||
      input.dispatchModeType === "queue_after_active") &&
    activeProviderThread?.pendingRollover === true &&
    activeProviderThread.providerInstanceId === input.targetInstanceId
  );
}

export function makeContextRolloverEffect(input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly sourceProviderThreadId: ProviderThreadId;
  readonly heldRunId: RunId;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${input.commandId}:provider-thread.rollover:${input.sourceProviderThreadId}:${input.heldRunId}`,
    commandId: input.commandId,
    threadId: input.threadId,
    request: {
      type: "provider-thread.rollover",
      sourceProviderThreadId: input.sourceProviderThreadId,
      heldRunId: input.heldRunId,
    },
  };
}

export const blocksQueuedCrossProviderHandoff = <E>(input: {
  readonly freshContext: boolean;
  readonly queueProviderThread: OrchestrationV2ProviderThread;
  readonly targetDriver: string;
  readonly targetInstanceId: ProviderInstanceId;
  readonly hasSelectedSession: boolean;
  readonly queuedCapabilities: OrchestrationV2ProviderCapabilities;
  readonly readAdapterCapabilities: Effect.Effect<OrchestrationV2ProviderCapabilities, E>;
}): Effect.Effect<boolean, E> =>
  input.freshContext || input.queueProviderThread.driver === input.targetDriver
    ? Effect.succeed(false)
    : (input.hasSelectedSession
        ? input.readAdapterCapabilities
        : Effect.succeed(input.queuedCapabilities)
      ).pipe(
        Effect.map((caps) =>
          blocksCrossProviderHandoff(
            caps,
            input.targetInstanceId,
            input.queueProviderThread.providerInstanceId,
          ),
        ),
      );

export function resolveCrossCoreRollbackTarget(input: {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">;
  readonly modelInstanceId: ProviderInstanceId;
  readonly targetCheckpointId: string;
  readonly targetProviderTurn?: OrchestrationV2ProviderTurn;
}):
  | { readonly ok: true; readonly providerThread: OrchestrationV2ProviderThread }
  | { readonly ok: false; readonly cause: string } {
  const { providerThread, projection, modelInstanceId, targetProviderTurn } = input;
  const hasHandle = (c: OrchestrationV2ProviderThread) =>
    c.providerSessionId !== null || c.nativeThreadRef?.strength === "strong";
  if (targetProviderTurn !== undefined) {
    const retired = projection.providerThreads.find(
      (c) => c.id === targetProviderTurn.providerThreadId,
    );
    if (
      retired !== undefined &&
      retired.providerInstanceId === modelInstanceId &&
      retired.driver === providerThread.driver &&
      retired.nativeHistoryPrunedAt == null &&
      hasHandle(retired)
    ) {
      return { ok: true, providerThread: retired };
    }
    return {
      ok: false,
      cause: `Cannot roll back provider thread ${providerThread.id} to checkpoint ${input.targetCheckpointId}: target provider turn ${targetProviderTurn.id} belongs to provider thread ${targetProviderTurn.providerThreadId}.`,
    };
  }
  const earliest = projection.providerThreads
    .filter(
      (c) =>
        c.ownerNodeId === null &&
        c.providerInstanceId === modelInstanceId &&
        c.firstRunOrdinal !== null,
    )
    .toSorted((a, b) => (a.firstRunOrdinal ?? 0) - (b.firstRunOrdinal ?? 0))[0];
  if (earliest?.nativeHistoryPrunedAt != null) {
    return {
      ok: false,
      cause: "Cannot roll back to thread start: earlier native history was already pruned.",
    };
  }
  if (
    earliest !== undefined &&
    earliest.id !== providerThread.id &&
    earliest.driver === providerThread.driver &&
    hasHandle(earliest)
  ) {
    return { ok: true, providerThread: earliest };
  }
  return { ok: true, providerThread };
}

export function resolveGuestTranslatedText(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
  guestSend: { readonly text: string; readonly guest: { readonly text: string } } | undefined,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly cause: string } {
  const original = readVerifiedGuestSource(command);
  if (original !== undefined && original !== guestSend?.guest.text) {
    return { ok: false, cause: "The guest message changed during translation." };
  }
  if (guestSend === undefined) return { ok: true, text: command.text };
  return {
    ok: true,
    text:
      original === undefined
        ? guestSend.text
        : guestSend.text.slice(0, guestSend.text.length - original.length) + command.text,
  };
}

const NATIVE_DELETION_BLOCKED_COMMANDS = new Set([
  "message.dispatch",
  "checkpoint.rollback",
  "thread.delete",
  "provider.switch",
  "thread.model-selection.set",
]);

export const isNativeDeletionBlockedCommand = (type: string): boolean =>
  NATIVE_DELETION_BLOCKED_COMMANDS.has(type);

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
  const archiveIfInactive = (
    core: OrchestrationV2ProviderThread,
    inactive: boolean,
  ): OrchestrationV2ProviderThread["status"] =>
    inactive && core.status !== "closed" && core.status !== "archived" ? "archived" : core.status;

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
            .flatMap((turn) => (turn.tokenUsage ? [turn.tokenUsage] : []))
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
            ...(input.activeImageCount !== undefined && {
              activeImageCount: input.activeImageCount,
            }),
            ...(input.activeImageBytes !== undefined && {
              activeImageBytes: input.activeImageBytes,
            }),
            ...(input.effectiveLimitTokens !== undefined && {
              effectiveLimitTokens: input.effectiveLimitTokens,
            }),
            ...(input.compactionAdvice !== undefined && {
              compactionAdvice: input.compactionAdvice,
            }),
            ...(input.metricThresholds !== undefined && {
              metricThresholds: input.metricThresholds,
            }),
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
            shallowEqualRecord(prev.metricThresholds, nextUsage.metricThresholds)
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
          const nextPending = input.pendingRollover ?? providerThread.pendingRollover;
          const nextPrunedAt =
            input.nativeHistoryPrunedAt !== undefined
              ? input.nativeHistoryPrunedAt
              : providerThread.nativeHistoryPrunedAt;
          const nextFreedBytes =
            input.freedNativeBytes === undefined
              ? providerThread.freedNativeBytes
              : input.freedNativeBytes === null
                ? null
                : Math.max(0, Math.round(input.freedNativeBytes));
          const nextStatus = archiveIfInactive(
            providerThread,
            nextPrunedAt != null || providerThread.id !== records.thread.activeProviderThreadId,
          );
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
                ...(nextPending !== undefined && { pendingRollover: nextPending }),
                ...(nextPrunedAt !== undefined && { nativeHistoryPrunedAt: nextPrunedAt }),
                ...(nextFreedBytes !== undefined && { freedNativeBytes: nextFreedBytes }),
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
          if (heldRun?.status === "queued" && heldRun.queueHeld === true) {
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
            if (core?.pendingRollover === true) {
              pendingEvents.push({
                type: "provider-thread.updated",
                threadId: input.threadId,
                occurredAt: now,
                payload: {
                  ...core,
                  status: archiveIfInactive(core, core.id !== targetActiveId),
                  pendingRollover: false,
                  updatedAt: now,
                },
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
