import {
  AuthOrchestrationOperateScope,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  type ProviderSessionId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export const CROSS_PROVIDER_HANDOFF_REJECTION =
  "Claude Code cannot receive conversation history from another provider. Start a new Claude Code thread to continue.";

export const CROSS_PROVIDER_HANDOFF_FAILURE = {
  signal: "cross-provider-handoff-blocked",
  title: "Context handoff unavailable",
  error: new Error(CROSS_PROVIDER_HANDOFF_REJECTION),
  message: CROSS_PROVIDER_HANDOFF_REJECTION,
} as const;

export const UPSTREAM_CONNECTION_RECHECK_MS = 30 * 1000;

export function blocksCrossProviderHandoff(
  capabilities: OrchestrationV2ProviderCapabilities,
  target: ProviderInstanceId,
  source: ProviderInstanceId | null | undefined,
): boolean {
  return (
    capabilities.context.acceptsCrossProviderHandoff === false &&
    source != null &&
    source !== target
  );
}

export function pendingContextHandoffs(
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  nativeThreadId: string | undefined,
) {
  return handoffs.filter(
    (handoff) =>
      nativeThreadId === undefined ||
      handoff.delivery?.nativeThreadId !== nativeThreadId ||
      handoff.delivery.status === "pending",
  );
}

export function hasForeignHandoffSource(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "contextTransfers" | "providerThreads" | "runs"
  >,
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  target: ProviderInstanceId,
): boolean {
  if (handoffs.length === 0) return false;
  const transfers = new Map(
    projection.contextTransfers.map((transfer) => [transfer.id, transfer.sourceProviderInstanceId]),
  );
  const providers = new Map(
    projection.providerThreads.map((thread) => [thread.id, thread.providerInstanceId]),
  );
  const runs = new Map(projection.runs.map((run) => [run.id, run.providerInstanceId]));
  const foreign = (source: ProviderInstanceId | null | undefined) =>
    source != null && source !== target;
  return handoffs.some(
    (handoff) =>
      (handoff.transferId != null && foreign(transfers.get(handoff.transferId))) ||
      handoff.fromProviderThreadIds.some((id) => foreign(providers.get(id))) ||
      handoff.history?.messages.some(
        (message) =>
          (message.runId !== null && foreign(runs.get(message.runId))) ||
          (message.providerThreadId !== null && foreign(providers.get(message.providerThreadId))),
      ),
  );
}

export function blocksCrossProviderSwitch(input: {
  readonly freshContext: boolean | undefined;
  readonly transitionType: string;
  readonly targetCapabilities: OrchestrationV2ProviderCapabilities | undefined;
  readonly targetInstanceId: ProviderInstanceId;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerSessions" | "providerThreads"
  >;
  readonly currentSession: OrchestrationV2ProviderSession | undefined;
}): boolean {
  if (
    input.freshContext ||
    input.transitionType !== "create_with_handoff" ||
    input.targetCapabilities === undefined
  ) {
    return false;
  }
  const sourceThread = input.projection.providerThreads.find(
    (thread) => thread.id === input.projection.thread.activeProviderThreadId,
  );
  const sourceInstanceId =
    sourceThread?.providerInstanceId ??
    input.currentSession?.providerInstanceId ??
    (input.projection.thread.historyOrigin === "v1_import"
      ? input.projection.thread.modelSelection.instanceId
      : undefined);
  return blocksCrossProviderHandoff(
    input.targetCapabilities,
    input.targetInstanceId,
    sourceInstanceId,
  );
}

export function hasBlockedCrossProviderHandoffs(input: {
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly nativeThreadId: string | undefined;
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly sideChatHandoff: OrchestrationV2ContextHandoff | undefined;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "contextTransfers" | "providerThreads" | "runs"
  >;
  readonly targetInstanceId: ProviderInstanceId;
}): boolean {
  if (input.capabilities.context.acceptsCrossProviderHandoff !== false) return false;
  const pending = pendingContextHandoffs(input.handoffs, input.nativeThreadId);
  if (input.sideChatHandoff) pending.push(input.sideChatHandoff);
  return hasForeignHandoffSource(input.projection, pending, input.targetInstanceId);
}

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

export function stripContextGuardianIdleCompaction<
  T extends { readonly idleCompaction?: OrchestrationV2IdleCompaction | undefined },
>(value: T): T {
  if (value.idleCompaction !== "contextGuardian") return value;
  const { idleCompaction: _idleCompaction, ...rest } = value;
  return rest as T;
}

export function projectCustomMessageEventForWire(
  event: Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }>,
): OrchestrationV2DomainEvent {
  const payload = stripContextGuardianIdleCompaction(event.payload);
  return payload === event.payload ? event : { ...event, payload };
}

export function canLoadRollbackContext(
  thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    "activeProviderThreadId" | "modelSelection"
  >,
  providerThread: OrchestrationV2ProviderThread | undefined,
): boolean {
  if (providerThread === undefined) return false;
  const hasHandle =
    providerThread.providerSessionId !== null ||
    providerThread.nativeThreadRef?.strength === "strong";
  if (!hasHandle) return false;
  return (
    providerThread.id === thread.activeProviderThreadId ||
    (providerThread.nativeHistoryPrunedAt == null &&
      providerThread.status !== "closed" &&
      providerThread.providerInstanceId === thread.modelSelection.instanceId)
  );
}

export function isInvalidRollbackProviderThread(
  providerThread: OrchestrationV2ProviderThread | undefined,
  providerSession: OrchestrationV2ProviderSession | undefined,
): boolean {
  return (
    providerThread === undefined ||
    providerThread.driver === "antigravity" ||
    (providerSession !== undefined &&
      (!providerSession.capabilities.checkpointing.providerCanRollbackConversation ||
        !providerSession.capabilities.threads.canRollbackThread)) ||
    (providerThread.providerSessionId === null &&
      providerThread.nativeThreadRef?.strength !== "strong")
  );
}

export function isCrossCoreRollbackUnavailable(
  providerThread: OrchestrationV2ProviderThread,
  activeProviderThreadId: ProviderThreadId | null,
): boolean {
  return (
    providerThread.id !== activeProviderThreadId &&
    (providerThread.nativeHistoryPrunedAt != null || providerThread.status === "closed")
  );
}

export const detachSupersededActiveCore = <E1, E2>(input: {
  readonly isCrossCoreRollback: boolean;
  readonly threadId: ThreadId;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly targetProviderSessionId: ProviderSessionId | null;
  readonly getProviderThreads: Effect.Effect<
    { readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread> },
    E1
  >;
  readonly detachSession: (args: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail: string;
  }) => Effect.Effect<unknown, E2>;
}): Effect.Effect<void> =>
  !input.isCrossCoreRollback || input.activeProviderThreadId === null
    ? Effect.void
    : Effect.gen(function* () {
        const { providerThreads } = yield* input.getProviderThreads.pipe(
          Effect.orElseSucceed(() => ({
            providerThreads: [] as ReadonlyArray<OrchestrationV2ProviderThread>,
          })),
        );
        const superseded = providerThreads.find((c) => c.id === input.activeProviderThreadId);
        if (
          superseded?.providerSessionId != null &&
          superseded.providerSessionId !== input.targetProviderSessionId
        ) {
          yield* input
            .detachSession({
              providerSessionId: superseded.providerSessionId,
              threadId: input.threadId,
              detail: "Rolled back to an earlier conversation core.",
            })
            .pipe(Effect.ignore);
        }
      });

export const collectSupersededCoreCloseEvents = Effect.fn(
  "OrchestrationHooks.collectSupersededCoreCloseEvents",
)(function* <E1, E2>(input: {
  readonly threadId: ThreadId;
  readonly targetProviderThreadId: ProviderThreadId;
  readonly targetOrdinal: number;
  readonly now: DateTime.Utc;
  readonly getProviderThreads: Effect.Effect<
    { readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread> },
    E1
  >;
  readonly makeEvent: (
    event: Omit<
      Extract<OrchestrationV2DomainEvent, { readonly type: "provider-thread.updated" }>,
      "id"
    >,
  ) => Effect.Effect<OrchestrationV2DomainEvent, E2>;
}): Effect.fn.Return<ReadonlyArray<OrchestrationV2DomainEvent>, E1 | E2> {
  const { providerThreads } = yield* input.getProviderThreads;
  const events: Array<OrchestrationV2DomainEvent> = [];
  for (const core of providerThreads) {
    if (
      core.id !== input.targetProviderThreadId &&
      core.ownerNodeId === null &&
      (core.firstRunOrdinal ?? 0) > input.targetOrdinal &&
      core.status !== "closed"
    ) {
      events.push(
        yield* input.makeEvent({
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver: core.driver,
          providerInstanceId: core.providerInstanceId,
          occurredAt: input.now,
          payload: { ...core, status: "closed", pendingRollover: false, updatedAt: input.now },
        }),
      );
    }
  }
  return events;
});

export const probeActiveUpstreamConnection = (
  runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
  skip: boolean,
): Effect.Effect<boolean> =>
  skip || runtime.hasActiveUpstreamConnection === undefined
    ? Effect.succeed(false)
    : runtime.hasActiveUpstreamConnection.pipe(Effect.catchCause(() => Effect.succeed(false)));

export const shouldDeferThreadUnloadForUpstream = Effect.fn(
  "OrchestrationHooks.shouldDeferThreadUnloadForUpstream",
)(function* (input: {
  readonly archive: boolean;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly pinnedSinceMs: number | null;
  readonly maxIdlePinMs: number;
}) {
  if (input.archive || input.runtime.hasActiveUpstreamConnection === undefined) return false;
  const now = yield* Clock.currentTimeMillis;
  const pinnedForMs = input.pinnedSinceMs === null ? 0 : now - input.pinnedSinceMs;
  if (pinnedForMs >= input.maxIdlePinMs) return false;
  return yield* probeActiveUpstreamConnection(input.runtime, false);
});

export function makeInstanceReplacementGuard<
  TEntry extends {
    readonly openedInstanceIdentity: object | undefined;
    readonly runtime: {
      readonly instanceId: ProviderInstanceId;
      readonly providerSessionId: ProviderSessionId;
    };
  },
>(input: {
  readonly sessions: Ref.Ref<Map<string, TEntry>>;
  readonly sessionKey: (providerSessionId: ProviderSessionId) => string;
  readonly instanceIdentity:
    | ((instanceId: ProviderInstanceId) => Effect.Effect<object | undefined>)
    | undefined;
  readonly subscribeChanges:
    | Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>
    | undefined;
  readonly layerScope: Scope.Scope;
  readonly releaseReplaced: (args: {
    readonly providerSessionId: ProviderSessionId;
    readonly detail: string;
    readonly keepIf: Effect.Effect<boolean>;
  }) => Effect.Effect<void>;
}) {
  const releaseIfReplaced = Effect.fn("OrchestrationHooks.releaseIfInstanceReplaced")(function* (
    entry: TEntry,
  ) {
    if (entry.openedInstanceIdentity === undefined || input.instanceIdentity === undefined) {
      return false;
    }
    if (
      (yield* input.instanceIdentity(entry.runtime.instanceId)) === entry.openedInstanceIdentity
    ) {
      return false;
    }
    const providerSessionId = entry.runtime.providerSessionId;
    yield* input.releaseReplaced({
      providerSessionId,
      detail: `Provider instance ${entry.runtime.instanceId} configuration changed; reopening the provider session.`,
      keepIf: Ref.get(input.sessions).pipe(
        Effect.map((current) => current.get(input.sessionKey(providerSessionId)) !== entry),
      ),
    });
    return true;
  });
  const watch: Effect.Effect<void> =
    input.subscribeChanges === undefined || input.instanceIdentity === undefined
      ? Effect.void
      : Effect.scoped(
          input.subscribeChanges.pipe(
            Effect.flatMap((changes) =>
              Stream.runForEach(Stream.fromSubscription(changes), () =>
                Effect.flatMap(Ref.get(input.sessions), (current) =>
                  Effect.forEach([...current.values()], releaseIfReplaced, {
                    concurrency: "unbounded",
                    discard: true,
                  }),
                ),
              ),
            ),
          ),
        ).pipe(Effect.forkIn(input.layerScope, { startImmediately: true }), Effect.asVoid);
  return { releaseIfReplaced, watch };
}

export function hasOperateScope(session: { readonly scopes: ReadonlySet<string> }): boolean {
  return session.scopes.has(AuthOrchestrationOperateScope);
}

export function isRetryOutcome(
  outcome: void | string | { readonly retryAfterMs: number },
): outcome is "retry" | { readonly retryAfterMs: number } {
  return outcome === "retry" || (typeof outcome === "object" && outcome !== null);
}

export function providerThreadNeedsExistingRow(
  payload: OrchestrationV2ProviderThread,
  pendingBackgroundTasksNeedStamps: (
    tasks: NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>,
  ) => boolean,
): boolean {
  return (
    payload.pendingRollover === undefined ||
    payload.nativeHistoryPrunedAt === undefined ||
    payload.freedNativeBytes === undefined ||
    pendingBackgroundTasksNeedStamps(payload.pendingBackgroundTasks ?? [])
  );
}

export function optionCapabilities<
  T extends { readonly capabilities: OrchestrationV2ProviderCapabilities },
>(opt: Option.Option<T>): OrchestrationV2ProviderCapabilities | undefined {
  return Option.isSome(opt) ? opt.value.capabilities : undefined;
}
