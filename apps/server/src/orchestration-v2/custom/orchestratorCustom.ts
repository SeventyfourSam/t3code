/**
 * Custom decision helpers and state-mutation methods plugged into `Orchestrator.ts`.
 * Handles context-rollover triggering, queued cross-provider handoff checks, cross-core rollback
 * target resolution, guest-translation verification, native-deletion command blocking, and locked
 * system-event writers for telemetry, rollover state, and held-run release.
 */
import type * as C from "@t3tools/contracts";
import { isCompactionCommandMessage } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { readVerifiedGuestSource } from "../../translation/guest.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { latestTurnUsage } from "../NativeCoreStorage.ts";
import type { OrchestratorProjectionError, OrchestratorV2Error } from "../Orchestrator.ts";
import type * as ProjectionStore from "../ProjectionStore.ts";
import { blocksCrossProviderHandoff } from "./orchestrationHooks.ts";

type PT = C.OrchestrationV2ProviderThread;
type Ev = Omit<C.OrchestrationV2DomainEvent, "id">;
export type OrchestratorCustomMethods = ReturnType<typeof makeOrchestratorCustomMethods>;

const shallowEqual = (
  a: Readonly<Record<string, unknown>> | undefined,
  b: Readonly<Record<string, unknown>> | undefined,
) =>
  a === b ||
  (Boolean(a && b) &&
    Object.keys(a!).length === Object.keys(b!).length &&
    Object.keys(a!).every((k) => a![k] === b![k]));

const definedFields = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

export const rolloverKindField = (kind: C.OrchestrationV2RolloverKind | undefined) =>
  kind === undefined ? {} : { rolloverKind: kind };

// Only normal, non-slash user messages on an unblocked thread with pendingRollover trigger automatic rollover.
export const shouldTriggerContextRollover = (i: {
  readonly blockedByRunOrSetup: boolean;
  readonly freshContext: boolean;
  readonly command: Extract<C.OrchestrationV2Command, { readonly type: "message.dispatch" }>;
  readonly dispatchText: string;
  readonly dispatchModeType: string;
  readonly activeProviderThread: PT | undefined;
  readonly targetInstanceId: C.ProviderInstanceId;
}): boolean =>
  !i.blockedByRunOrSetup &&
  !i.freshContext &&
  i.command.rolloverKind === undefined &&
  i.command.createdBy === "user" &&
  i.command.scheduledTaskId === undefined &&
  !isCompactionCommandMessage({ role: "user", ...i.command }) &&
  !i.dispatchText.trim().startsWith("/") &&
  (i.dispatchModeType === "start_immediately" || i.dispatchModeType === "queue_after_active") &&
  i.activeProviderThread?.pendingRollover === true &&
  i.activeProviderThread.providerInstanceId === i.targetInstanceId;

export const makeContextRolloverEffect = (i: {
  readonly commandId: C.CommandId;
  readonly threadId: C.ThreadId;
  readonly sourceProviderThreadId: C.ProviderThreadId;
  readonly heldRunId: C.RunId;
}): PendingOrchestrationEffectV2 => ({
  id: `effect:${i.commandId}:provider-thread.rollover:${i.sourceProviderThreadId}:${i.heldRunId}`,
  commandId: i.commandId,
  threadId: i.threadId,
  request: {
    type: "provider-thread.rollover",
    sourceProviderThreadId: i.sourceProviderThreadId,
    heldRunId: i.heldRunId,
  },
});

export const blocksQueuedCrossProviderHandoff = <E>(i: {
  readonly freshContext: boolean;
  readonly queueProviderThread: PT;
  readonly targetDriver: string;
  readonly targetInstanceId: C.ProviderInstanceId;
  readonly hasSelectedSession: boolean;
  readonly queuedCapabilities: C.OrchestrationV2ProviderCapabilities;
  readonly readAdapterCapabilities: Effect.Effect<C.OrchestrationV2ProviderCapabilities, E>;
}): Effect.Effect<boolean, E> =>
  i.freshContext || i.queueProviderThread.driver === i.targetDriver
    ? Effect.succeed(false)
    : (i.hasSelectedSession
        ? i.readAdapterCapabilities
        : Effect.succeed(i.queuedCapabilities)
      ).pipe(
        Effect.map((caps) =>
          blocksCrossProviderHandoff(
            caps,
            i.targetInstanceId,
            i.queueProviderThread.providerInstanceId,
          ),
        ),
      );

// Resolves rollback target core from the target turn (or earliest root core for thread-start rollback),
// rejecting if native history was pruned or lacks a resumable handle on the active instance.
export function resolveCrossCoreRollbackTarget(i: {
  readonly providerThread: PT;
  readonly projection: Pick<C.OrchestrationV2ThreadProjection, "providerThreads">;
  readonly modelInstanceId: C.ProviderInstanceId;
  readonly targetCheckpointId: string;
  readonly targetProviderTurn?: C.OrchestrationV2ProviderTurn;
}):
  | { readonly ok: true; readonly providerThread: PT }
  | { readonly ok: false; readonly cause: string } {
  const { providerThread: pt, projection, modelInstanceId: instId, targetProviderTurn: turn } = i;
  const okHandle = (c: PT) =>
    c.driver === pt.driver &&
    (c.providerSessionId !== null || c.nativeThreadRef?.strength === "strong");
  if (turn !== undefined) {
    const ret = projection.providerThreads.find((c) => c.id === turn.providerThreadId);
    return ret &&
      ret.providerInstanceId === instId &&
      ret.nativeHistoryPrunedAt == null &&
      okHandle(ret)
      ? { ok: true, providerThread: ret }
      : {
          ok: false,
          cause: `Cannot roll back provider thread ${pt.id} to checkpoint ${i.targetCheckpointId}: target provider turn ${turn.id} belongs to provider thread ${turn.providerThreadId}.`,
        };
  }
  const earliest = projection.providerThreads
    .filter(
      (c) =>
        c.ownerNodeId === null && c.providerInstanceId === instId && c.firstRunOrdinal !== null,
    )
    .toSorted((a, b) => (a.firstRunOrdinal ?? 0) - (b.firstRunOrdinal ?? 0))[0];
  if (earliest?.nativeHistoryPrunedAt != null)
    return {
      ok: false,
      cause: "Cannot roll back to thread start: earlier native history was already pruned.",
    };
  return {
    ok: true,
    providerThread: earliest && earliest.id !== pt.id && okHandle(earliest) ? earliest : pt,
  };
}

// Verifies guest source text did not mutate during async translation, then splices translated text onto any prefix.
export function resolveGuestTranslatedText(
  command: Extract<C.OrchestrationV2Command, { readonly type: "message.dispatch" }>,
  guestSend: { readonly text: string; readonly guest: { readonly text: string } } | undefined,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly cause: string } {
  const orig = readVerifiedGuestSource(command);
  if (orig !== undefined && orig !== guestSend?.guest.text)
    return { ok: false, cause: "The guest message changed during translation." };
  if (!guestSend) return { ok: true, text: command.text };
  return {
    ok: true,
    text:
      orig === undefined
        ? guestSend.text
        : guestSend.text.slice(0, guestSend.text.length - orig.length) + command.text,
  };
}

// Mutating commands rejected while a thread has nativeDeletionPending awaiting provider history cleanup.
const NATIVE_DELETION_BLOCKED = new Set([
  "message.dispatch",
  "checkpoint.rollback",
  "thread.delete",
  "provider.switch",
  "thread.model-selection.set",
]);
export const isNativeDeletionBlockedCommand = (type: string): boolean =>
  NATIVE_DELETION_BLOCKED.has(type);

export function makeOrchestratorCustomMethods<EW, ES>(deps: {
  readonly threadDispatch: {
    readonly withLock: <A, E, R>(
      threadId: C.ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  };
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly writeSystemEvents: (events: ReadonlyArray<Ev>) => Effect.Effect<unknown, EW>;
  readonly startNextQueuedRun: (threadId: C.ThreadId) => Effect.Effect<unknown, ES>;
  readonly projectionError: (threadId: C.ThreadId, cause: unknown) => OrchestratorProjectionError;
}) {
  const archiveIfInactive = (c: PT, inactive: boolean): PT["status"] =>
    inactive && c.status !== "closed" && c.status !== "archived" ? "archived" : c.status;
  const locked = <A, E>(
    tid: C.ThreadId,
    body: Effect.Effect<A, E>,
  ): Effect.Effect<A, OrchestratorV2Error> =>
    deps.threadDispatch.withLock(
      tid,
      body.pipe(Effect.mapError((cause): OrchestratorV2Error => deps.projectionError(tid, cause))),
    );
  const ptEv = (threadId: C.ThreadId, payload: PT, occurredAt: DateTime.Utc) => ({
    type: "provider-thread.updated" as const,
    threadId,
    occurredAt,
    payload,
  });

  return {
    // Skips writing synthetic zero-token telemetry when no prior usage/images/advice exist, and dedupes unchanged patches.
    updateProviderThreadContextTelemetry: Effect.fn(
      "OrchestratorV2.updateProviderThreadContextTelemetry",
    )(
      (input: {
        readonly threadId: C.ThreadId;
        readonly providerThreadId: C.ProviderThreadId;
        readonly activeImageCount?: number;
        readonly activeImageBytes?: number;
        readonly effectiveLimitTokens?: number;
        readonly compactionAdvice?: C.ContextCompactionAdvice | null;
        readonly metricThresholds?: C.ContextMetricThresholds;
      }) =>
        locked(
          input.threadId,
          Effect.gen(function* () {
            const rec = yield* deps.projectionStore.getThreadRecords(
              input.threadId,
              ["providerThreads", "providerTurns"],
              {
                providerThreadIds: [input.providerThreadId],
                providerTurnThreadIds: [input.providerThreadId],
                latestProviderTurnUsageOnly: true,
              },
            );
            const pt = rec.providerThreads.find((c) => c.id === input.providerThreadId);
            if (!pt) return;
            const latestTokens = latestTurnUsage(rec.providerTurns)?.usedTokens;
            const prev = pt.contextUsage;
            if (
              !prev &&
              latestTokens === undefined &&
              (input.activeImageCount ?? 0) === 0 &&
              input.compactionAdvice == null
            )
              return;
            const { threadId: _t, providerThreadId: _p, ...patch } = input;
            const next = {
              ...(prev ?? { usedTokens: latestTokens ?? 0 }),
              ...definedFields(patch),
            };
            const [pa, na] = [prev?.compactionAdvice, next.compactionAdvice];
            const sameAdvice =
              pa === na ||
              (pa != null &&
                na != null &&
                pa.decision === na.decision &&
                pa.reason === na.reason &&
                pa.updatedAt === na.updatedAt);
            if (
              prev &&
              prev.activeImageCount === next.activeImageCount &&
              prev.activeImageBytes === next.activeImageBytes &&
              prev.effectiveLimitTokens === next.effectiveLimitTokens &&
              sameAdvice &&
              shallowEqual(prev.metricThresholds, next.metricThresholds)
            )
              return;
            const now = yield* DateTime.now;
            yield* deps.writeSystemEvents([
              ptEv(input.threadId, { ...pt, contextUsage: next, updatedAt: now }, now),
            ]);
          }),
        ),
    ),

    updateProviderThreadRolloverState: Effect.fn(
      "OrchestratorV2.updateProviderThreadRolloverState",
    )(
      (input: {
        readonly threadId: C.ThreadId;
        readonly providerThreadId: C.ProviderThreadId;
        readonly pendingRollover?: boolean;
        readonly nativeHistoryPrunedAt?: DateTime.Utc | null;
        readonly freedNativeBytes?: number | null;
      }) =>
        locked(
          input.threadId,
          Effect.gen(function* () {
            const rec = yield* deps.projectionStore.getThreadRecords(
              input.threadId,
              ["providerThreads"],
              {
                providerThreadIds: [input.providerThreadId],
              },
            );
            const pt = rec.providerThreads.find((c) => c.id === input.providerThreadId);
            if (!pt) return;
            const nextPending = input.pendingRollover ?? pt.pendingRollover;
            const nextPruned =
              input.nativeHistoryPrunedAt !== undefined
                ? input.nativeHistoryPrunedAt
                : pt.nativeHistoryPrunedAt;
            const nextFreed =
              input.freedNativeBytes === undefined
                ? pt.freedNativeBytes
                : input.freedNativeBytes === null
                  ? null
                  : Math.max(0, Math.round(input.freedNativeBytes));
            const nextStatus = archiveIfInactive(
              pt,
              nextPruned != null || pt.id !== rec.thread.activeProviderThreadId,
            );
            if (
              pt.pendingRollover === nextPending &&
              pt.nativeHistoryPrunedAt === nextPruned &&
              pt.freedNativeBytes === nextFreed &&
              pt.status === nextStatus
            )
              return;
            const now = yield* DateTime.now;
            yield* deps.writeSystemEvents([
              ptEv(
                input.threadId,
                {
                  ...pt,
                  status: nextStatus,
                  ...definedFields({
                    pendingRollover: nextPending,
                    nativeHistoryPrunedAt: nextPruned,
                    freedNativeBytes: nextFreed,
                  }),
                  updatedAt: now,
                },
                now,
              ),
            ]);
          }),
        ),
    ),

    // Atomically unholds the queued user run, optionally clears pendingRollover or restores the prior active core
    // on rollover fallback, and kicks startNextQueuedRun only when resumeNow is explicitly requested.
    releaseHeldRolloverRun: Effect.fn("OrchestratorV2.releaseHeldRolloverRun")(
      (input: {
        readonly threadId: C.ThreadId;
        readonly runId: C.RunId;
        readonly clearPendingRolloverOn?: C.ProviderThreadId;
        readonly restoreActiveProviderThreadId?: C.ProviderThreadId;
        readonly resumeNow?: boolean;
      }) =>
        locked(
          input.threadId,
          Effect.gen(function* () {
            const rec = yield* deps.projectionStore.getThreadRecords(
              input.threadId,
              ["runs", "providerThreads"],
              {},
            );
            const now = yield* DateTime.now;
            const events: Ev[] = [];
            const held = rec.runs.find((c) => c.id === input.runId);
            if (held?.status === "queued" && held.queueHeld === true) {
              events.push({
                type: "run.updated",
                threadId: input.threadId,
                runId: held.id,
                providerInstanceId: held.providerInstanceId,
                occurredAt: now,
                payload: { ...held, queueHeld: false },
              });
            }
            if (input.clearPendingRolloverOn !== undefined) {
              const core = rec.providerThreads.find((c) => c.id === input.clearPendingRolloverOn);
              const targetActive =
                input.restoreActiveProviderThreadId ?? rec.thread.activeProviderThreadId;
              if (core?.pendingRollover === true) {
                events.push(
                  ptEv(
                    input.threadId,
                    {
                      ...core,
                      status: archiveIfInactive(core, core.id !== targetActive),
                      pendingRollover: false,
                      updatedAt: now,
                    },
                    now,
                  ),
                );
              }
            }
            if (
              input.restoreActiveProviderThreadId !== undefined &&
              rec.thread.activeProviderThreadId !== input.restoreActiveProviderThreadId
            ) {
              events.push({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: rec.thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...rec.thread,
                  activeProviderThreadId: input.restoreActiveProviderThreadId,
                  updatedAt: now,
                },
              });
            }
            if (events.length > 0) yield* deps.writeSystemEvents(events);
            if (input.resumeNow === true)
              yield* deps.startNextQueuedRun(input.threadId).pipe(Effect.ignore);
          }),
        ),
    ),
  };
}
