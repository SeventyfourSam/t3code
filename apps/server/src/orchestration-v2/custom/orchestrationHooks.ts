/**
 * Thin custom hook library imported directly by upstream orchestration modules (`CommandPolicy.ts`,
 * `Orchestrator.ts`, `ProviderSwitchService.ts`, `ProviderTurnStartService.ts`, `CheckpointRollbackService.ts`,
 * `ProviderSessionManager.ts`, `EffectOutbox.ts`, `ProjectionStore.ts`, `WireProjection.ts`).
 * Isolates fork-only policies (handoff gating, rollover/deletion schemas, cross-core rollback, idle pinning).
 */
import type * as C from "@t3tools/contracts";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
} from "@t3tools/contracts";
import type * as PA from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

type PT = C.OrchestrationV2ProviderThread;
type Caps = C.OrchestrationV2ProviderCapabilities;
type Proj = C.OrchestrationV2ThreadProjection;
type Ev = C.OrchestrationV2DomainEvent;
type Runtime = PA.ProviderAdapterSessionRuntime;

export const CROSS_PROVIDER_HANDOFF_REJECTION =
  "Claude Code cannot receive conversation history from another provider. Start a new Claude Code thread to continue.";

export const CROSS_PROVIDER_HANDOFF_FAILURE = {
  signal: "cross-provider-handoff-blocked",
  title: "Context handoff unavailable",
  error: new Error(CROSS_PROVIDER_HANDOFF_REJECTION),
  message: CROSS_PROVIDER_HANDOFF_REJECTION,
} as const;

export const UPSTREAM_CONNECTION_RECHECK_MS = 30_000;

export const blocksCrossProviderHandoff = (
  capabilities: Caps,
  target: C.ProviderInstanceId,
  source: C.ProviderInstanceId | null | undefined,
): boolean =>
  capabilities.context.acceptsCrossProviderHandoff === false && source != null && source !== target;

// Inspects transfer records, source provider threads, and message origins so Claude blocks cross-provider context.
export function hasForeignHandoffSource(
  projection: Pick<Proj, "contextTransfers" | "providerThreads" | "runs">,
  handoffs: ReadonlyArray<C.OrchestrationV2ContextHandoff>,
  target: C.ProviderInstanceId,
): boolean {
  if (handoffs.length === 0) return false;
  const transfers = new Map(
    projection.contextTransfers.map((t) => [t.id, t.sourceProviderInstanceId]),
  );
  const providers = new Map(projection.providerThreads.map((t) => [t.id, t.providerInstanceId]));
  const runs = new Map(projection.runs.map((r) => [r.id, r.providerInstanceId]));
  const foreign = (s: C.ProviderInstanceId | null | undefined) => s != null && s !== target;
  return handoffs.some(
    (h) =>
      (h.transferId != null && foreign(transfers.get(h.transferId))) ||
      h.fromProviderThreadIds.some((id) => foreign(providers.get(id))) ||
      h.history?.messages.some(
        (m) =>
          (m.runId !== null && foreign(runs.get(m.runId))) ||
          (m.providerThreadId !== null && foreign(providers.get(m.providerThreadId))),
      ),
  );
}

export function blocksCrossProviderSwitch(i: {
  readonly freshContext: boolean | undefined;
  readonly transitionType: string;
  readonly targetCapabilities: Caps | undefined;
  readonly targetInstanceId: C.ProviderInstanceId;
  readonly projection: Pick<Proj, "thread" | "providerSessions" | "providerThreads">;
  readonly currentSession: C.OrchestrationV2ProviderSession | undefined;
}): boolean {
  if (i.freshContext || i.transitionType !== "create_with_handoff" || !i.targetCapabilities)
    return false;
  const { thread, providerThreads } = i.projection;
  const srcId =
    providerThreads.find((t) => t.id === thread.activeProviderThreadId)?.providerInstanceId ??
    i.currentSession?.providerInstanceId ??
    (thread.historyOrigin === "v1_import" ? thread.modelSelection.instanceId : undefined);
  return blocksCrossProviderHandoff(i.targetCapabilities, i.targetInstanceId, srcId);
}

export function hasBlockedCrossProviderHandoffs(i: {
  readonly capabilities: Caps;
  readonly nativeThreadId: string | undefined;
  readonly handoffs: ReadonlyArray<C.OrchestrationV2ContextHandoff>;
  readonly sideChatHandoff: C.OrchestrationV2ContextHandoff | undefined;
  readonly projection: Pick<Proj, "contextTransfers" | "providerThreads" | "runs">;
  readonly targetInstanceId: C.ProviderInstanceId;
}): boolean {
  if (i.capabilities.context.acceptsCrossProviderHandoff !== false) return false;
  const pending = i.handoffs.filter(
    (h) =>
      i.nativeThreadId === undefined ||
      h.delivery?.nativeThreadId !== i.nativeThreadId ||
      h.delivery.status === "pending",
  );
  if (i.sideChatHandoff) pending.push(i.sideChatHandoff);
  return hasForeignHandoffSource(i.projection, pending, i.targetInstanceId);
}

// Extended outbox effect schemas merged into `EffectOutbox.ts` and executed via `runtimeLayerCustom.ts`.
export const CUSTOM_ORCHESTRATION_EFFECT_REQUEST_SCHEMAS = [
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollover"),
    sourceProviderThreadId: ProviderThreadId,
    heldRunId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-history.finalize"),
    deletions: Schema.Array(
      Schema.Struct({
        effectId: Schema.String,
        nativeId: Schema.String,
        providerInstanceId: ProviderInstanceId,
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-history.delete"),
    historyProfile: Schema.optional(Schema.String),
    storeCwd: Schema.optional(Schema.String),
    unverified: Schema.optional(Schema.Literal(true)),
    providerInstanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    nativeId: Schema.String,
  }),
] as const;

export const CUSTOM_REPLAY_SAFE_EFFECT_TYPES = [
  "provider-thread.rollover",
  "provider-history.delete",
  "provider-history.finalize",
] as const;

// Hides internal contextGuardian idleCompaction tag on wire projection so clients treat it as normal compaction.
export function stripContextGuardianIdleCompaction<
  T extends { readonly idleCompaction?: C.OrchestrationV2IdleCompaction | undefined },
>(value: T): T {
  if (value.idleCompaction !== "contextGuardian") return value;
  const { idleCompaction: _, ...rest } = value;
  return rest as T;
}

export function projectCustomMessageEventForWire(
  event: Extract<Ev, { readonly type: "message.updated" }>,
): Ev {
  const payload = stripContextGuardianIdleCompaction(event.payload);
  return payload === event.payload ? event : { ...event, payload };
}

const hasHandle = (pt: PT) =>
  pt.providerSessionId !== null || pt.nativeThreadRef?.strength === "strong";

// Cross-core rollback permits loading an inactive core only if its native history is unpruned,
// it is not closed, it matches the thread's active instance, and it has a session or strong ref.
export const canLoadRollbackContext = (
  thread: Pick<Proj["thread"], "activeProviderThreadId" | "modelSelection">,
  pt: PT | undefined,
): boolean =>
  pt !== undefined &&
  hasHandle(pt) &&
  (pt.id === thread.activeProviderThreadId ||
    (pt.nativeHistoryPrunedAt == null &&
      pt.status !== "closed" &&
      pt.providerInstanceId === thread.modelSelection.instanceId));

export const isInvalidRollbackProviderThread = (
  pt: PT | undefined,
  session: C.OrchestrationV2ProviderSession | undefined,
): boolean =>
  pt === undefined ||
  pt.driver === "antigravity" ||
  (session !== undefined &&
    (!session.capabilities.checkpointing.providerCanRollbackConversation ||
      !session.capabilities.threads.canRollbackThread)) ||
  !hasHandle(pt);

export const isCrossCoreRollbackUnavailable = (
  pt: PT,
  activeId: C.ProviderThreadId | null,
): boolean => pt.id !== activeId && (pt.nativeHistoryPrunedAt != null || pt.status === "closed");

export const detachSupersededActiveCore = <E1, E2>(i: {
  readonly isCrossCoreRollback: boolean;
  readonly threadId: C.ThreadId;
  readonly activeProviderThreadId: C.ProviderThreadId | null;
  readonly targetProviderSessionId: C.ProviderSessionId | null;
  readonly getProviderThreads: Effect.Effect<{ readonly providerThreads: ReadonlyArray<PT> }, E1>;
  readonly detachSession: (args: {
    readonly providerSessionId: C.ProviderSessionId;
    readonly threadId: C.ThreadId;
    readonly detail: string;
  }) => Effect.Effect<unknown, E2>;
}): Effect.Effect<void> =>
  !i.isCrossCoreRollback || i.activeProviderThreadId === null
    ? Effect.void
    : Effect.gen(function* () {
        const { providerThreads } = yield* i.getProviderThreads.pipe(
          Effect.orElseSucceed(() => ({ providerThreads: [] as ReadonlyArray<PT> })),
        );
        const sup = providerThreads.find((c) => c.id === i.activeProviderThreadId);
        if (sup?.providerSessionId != null && sup.providerSessionId !== i.targetProviderSessionId) {
          yield* i
            .detachSession({
              providerSessionId: sup.providerSessionId,
              threadId: i.threadId,
              detail: "Rolled back to an earlier conversation core.",
            })
            .pipe(Effect.ignore);
        }
      });

// Rolling back into an earlier core closes all newer root cores so they cannot be resumed or rolled back to.
export const collectSupersededCoreCloseEvents = Effect.fn(
  "OrchestrationHooks.collectSupersededCoreCloseEvents",
)(function* <E1, E2>(i: {
  readonly threadId: C.ThreadId;
  readonly targetProviderThreadId: C.ProviderThreadId;
  readonly targetOrdinal: number;
  readonly now: DateTime.Utc;
  readonly getProviderThreads: Effect.Effect<{ readonly providerThreads: ReadonlyArray<PT> }, E1>;
  readonly makeEvent: (
    event: Omit<Extract<Ev, { readonly type: "provider-thread.updated" }>, "id">,
  ) => Effect.Effect<Ev, E2>;
}): Effect.fn.Return<ReadonlyArray<Ev>, E1 | E2> {
  const events: Ev[] = [];
  for (const core of (yield* i.getProviderThreads).providerThreads) {
    if (
      core.id !== i.targetProviderThreadId &&
      core.ownerNodeId === null &&
      (core.firstRunOrdinal ?? 0) > i.targetOrdinal &&
      core.status !== "closed"
    ) {
      events.push(
        yield* i.makeEvent({
          type: "provider-thread.updated",
          threadId: i.threadId,
          driver: core.driver,
          providerInstanceId: core.providerInstanceId,
          occurredAt: i.now,
          payload: { ...core, status: "closed", pendingRollover: false, updatedAt: i.now },
        }),
      );
    }
  }
  return events;
});

export const probeActiveUpstreamConnection = (
  runtime: Runtime,
  skip: boolean,
): Effect.Effect<boolean> =>
  skip || !runtime.hasActiveUpstreamConnection
    ? Effect.succeed(false)
    : runtime.hasActiveUpstreamConnection.pipe(Effect.catchCause(() => Effect.succeed(false)));

// Defers idle session unload while an upstream TCP connection is live, capped by maxIdlePinMs (never on archive).
export const shouldDeferThreadUnloadForUpstream = Effect.fn(
  "OrchestrationHooks.shouldDeferThreadUnloadForUpstream",
)(function* (i: {
  readonly archive: boolean;
  readonly runtime: Runtime;
  readonly pinnedSinceMs: number | null;
  readonly maxIdlePinMs: number;
}) {
  if (i.archive || !i.runtime.hasActiveUpstreamConnection) return false;
  if (
    i.pinnedSinceMs !== null &&
    (yield* Clock.currentTimeMillis) - i.pinnedSinceMs >= i.maxIdlePinMs
  )
    return false;
  return yield* probeActiveUpstreamConnection(i.runtime, false);
});

// Closes live sessions when provider instance config identity changes, using keepIf to avoid racing newer opens.
export function makeInstanceReplacementGuard<
  TEntry extends {
    readonly openedInstanceIdentity: object | undefined;
    readonly runtime: {
      readonly instanceId: C.ProviderInstanceId;
      readonly providerSessionId: C.ProviderSessionId;
    };
  },
>(i: {
  readonly sessions: Ref.Ref<Map<string, TEntry>>;
  readonly sessionKey: (sid: C.ProviderSessionId) => string;
  readonly instanceIdentity:
    | ((id: C.ProviderInstanceId) => Effect.Effect<object | undefined>)
    | undefined;
  readonly subscribeChanges:
    | Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>
    | undefined;
  readonly layerScope: Scope.Scope;
  readonly releaseReplaced: (args: {
    readonly providerSessionId: C.ProviderSessionId;
    readonly detail: string;
    readonly keepIf: Effect.Effect<boolean>;
  }) => Effect.Effect<void>;
}) {
  const releaseIfReplaced = Effect.fn("OrchestrationHooks.releaseIfInstanceReplaced")(function* (
    entry: TEntry,
  ) {
    if (
      !entry.openedInstanceIdentity ||
      !i.instanceIdentity ||
      (yield* i.instanceIdentity(entry.runtime.instanceId)) === entry.openedInstanceIdentity
    )
      return false;
    const { providerSessionId, instanceId } = entry.runtime;
    yield* i.releaseReplaced({
      providerSessionId,
      detail: `Provider instance ${instanceId} configuration changed; reopening the provider session.`,
      keepIf: Ref.get(i.sessions).pipe(
        Effect.map((cur) => cur.get(i.sessionKey(providerSessionId)) !== entry),
      ),
    });
    return true;
  });
  const watch: Effect.Effect<void> =
    !i.subscribeChanges || !i.instanceIdentity
      ? Effect.void
      : Effect.scoped(
          i.subscribeChanges.pipe(
            Effect.flatMap((changes) =>
              Stream.runForEach(Stream.fromSubscription(changes), () =>
                Effect.flatMap(Ref.get(i.sessions), (cur) =>
                  Effect.forEach([...cur.values()], releaseIfReplaced, {
                    concurrency: "unbounded",
                    discard: true,
                  }),
                ),
              ),
            ),
          ),
        ).pipe(Effect.forkIn(i.layerScope, { startImmediately: true }), Effect.asVoid);
  return { releaseIfReplaced, watch };
}

export const isRetryOutcome = (
  outcome: void | string | { readonly retryAfterMs: number },
): outcome is "retry" | { readonly retryAfterMs: number } =>
  outcome === "retry" || (typeof outcome === "object" && outcome !== null);

// Tells `ProjectionStore.ts` to read existing DB rows so partial updates preserve rollover/pruning metadata.
export const providerThreadNeedsExistingRow = (
  p: PT,
  pendingBackgroundTasksNeedStamps: (tasks: NonNullable<PT["pendingBackgroundTasks"]>) => boolean,
): boolean =>
  p.pendingRollover === undefined ||
  p.nativeHistoryPrunedAt === undefined ||
  p.freedNativeBytes === undefined ||
  pendingBackgroundTasksNeedStamps(p.pendingBackgroundTasks ?? []);

export const optionCapabilities = <T extends { readonly capabilities: Caps }>(
  opt: Option.Option<T>,
): Caps | undefined => (Option.isSome(opt) ? opt.value.capabilities : undefined);
