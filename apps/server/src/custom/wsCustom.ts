/**
 * WebSocket RPC extension hooks wrapping thread subscriptions, message dispatch, native deletion, quota refresh, and custom handlers.
 * Imported exclusively by `ws.ts` (`WsCustom.*`); bridges translation, native sync, traffic monitoring, rollover, and ACP deletion.
 * Uses `CurrentSessionCanOperate` `Context.Reference` to gate side-effecting sync and indexing to operator-scoped sessions.
 */
import * as C from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ContextRolloverService from "../orchestration-v2/ContextRolloverService.ts";
import { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadContextDetailsQuery from "../orchestration-v2/ThreadContextDetailsQuery.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSessionMetricsQuery from "../orchestration-v2/ThreadSessionMetricsQuery.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import { removeEmptyScratchFolder } from "../project/custom/projectCustom.ts";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as TrafficMonitorService from "../traffic/TrafficMonitorService.ts";
import * as Translation from "../translation/ThreadTranslation.ts";
import { subscribeRemoteView } from "../translation/remoteView.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import { refreshInstanceQuota } from "../usage/custom/UsageLimitSourcesCustom.ts";

export class CurrentSessionCanOperate extends Context.Reference<boolean>(
  "t3/custom/CurrentSessionCanOperate",
  {
    defaultValue: () => false,
  },
) {}

export const refreshUsageOnlyProviders = Effect.fn("wsCustom.refreshUsageOnlyProviders")(
  function* (input: { readonly instanceId?: C.ProviderInstanceId | undefined }) {
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const sources = yield* UsageLimitSources.UsageLimitSources;
    const selected = (yield* registry.listInstances).filter(
      (i) => input.instanceId === undefined || i.instanceId === input.instanceId,
    );
    yield* Effect.forEach(
      selected,
      (inst) =>
        refreshInstanceQuota(inst, input.instanceId ? sources.refreshForInstance : undefined).pipe(
          Effect.mapError(
            (cause) =>
              new C.ProviderSetupError({
                instanceId: inst.instanceId,
                operation: "refresh",
                detail: "Could not refresh subscription limits.",
                cause,
              }),
          ),
        ),
      { concurrency: 3, discard: true },
    );
    if (!input.instanceId) yield* sources.refresh;
    return { providers: [] };
  },
);

export const syncBoundThreadOnRead = Effect.fn("wsCustom.syncBoundThreadOnRead")(function* (
  threadId: C.ThreadId,
) {
  const importer = yield* Effect.serviceOption(AgentSessionImporter.AgentSessionImporter);
  if ((yield* CurrentSessionCanOperate) && Option.isSome(importer))
    yield* importer.value.syncBoundThread(threadId).pipe(Effect.ignore);
});

export const translateProjectionOnRead = Effect.fn("wsCustom.translateProjectionOnRead")(function* <
  S extends { readonly projection: C.OrchestrationV2ThreadProjection },
>(snapshot: S) {
  const tr = yield* Effect.serviceOption(Translation.ThreadTranslation);
  return Option.isNone(tr)
    ? snapshot
    : {
        ...snapshot,
        projection: yield* tr.value.remote.projection(
          snapshot.projection,
          yield* CurrentSessionCanOperate,
        ),
      };
});

export const subscribeThreadWithCustomHooks = Effect.fn("wsCustom.subscribeThreadWithCustomHooks")(
  function* <E, R>(
    input: C.OrchestrationV2SubscribeThreadInput,
    subscribeBase: (
      input: C.OrchestrationV2SubscribeThreadInput,
    ) => Effect.Effect<Stream.Stream<C.OrchestrationV2ThreadStreamItem, E>, E, R>,
  ) {
    const canOperate = yield* CurrentSessionCanOperate;
    const importer = yield* Effect.serviceOption(AgentSessionImporter.AgentSessionImporter);
    if (canOperate && Option.isSome(importer))
      yield* importer.value.followBoundThread(input.threadId);
    const tr = yield* Effect.serviceOption(Translation.ThreadTranslation);
    if (
      Option.isNone(tr) ||
      input.separateTranslations ||
      !(yield* tr.value.isClaudeThread(input.threadId))
    )
      return yield* subscribeBase(input);
    // Remote/mobile clients without `separateTranslations` get inline translated streams; drop `afterSequence` so updates re-snapshot cleanly.
    const { afterSequence: _after, ...fromSnapshot } = input;
    return subscribeRemoteView(
      tr.value.remoteUpdates(input.threadId),
      Stream.unwrap(subscribeBase(fromSnapshot)).pipe(
        Stream.mapEffect((frame) => tr.value.remote.frame(input.threadId, frame, canOperate)),
      ),
    );
  },
);

export const dispatchClientMessageWithCustomHooks = Effect.fn(
  "wsCustom.dispatchClientMessageWithCustomHooks",
)(function* (
  incoming: C.OrchestrationV2Command,
  { managesProviders }: { readonly managesProviders: boolean },
) {
  // Cancel pending outbound translations on stop/dismiss, route translatable sends through `ThreadTranslation`, and strip `manualComposer`.
  const trOpt = yield* Effect.serviceOption(Translation.ThreadTranslation);
  if (Option.isSome(trOpt)) {
    const tr = trOpt.value;
    if (incoming.type === "thread.stop" || incoming.type === "run.interrupt")
      yield* tr.cancelPending(incoming.threadId);
    if (incoming.type === "thread.user-input.dismiss")
      yield* tr.cancelPending(
        incoming.threadId,
        C.runtimeRequestAnswerTranslationId(incoming.requestId),
      );
    if (
      incoming.type === "message.dispatch" ||
      incoming.type === "queued-run.edit" ||
      incoming.type === "runtime-request.respond" ||
      (incoming.type === "thread.create" && incoming.initialMessage !== undefined) ||
      (incoming.type === "thread.metadata.update" && incoming.continuation !== undefined)
    ) {
      const translated = yield* tr.dispatch(incoming, managesProviders);
      if (translated !== undefined) return translated;
    }
  }
  const cmd =
    incoming.type === "message.dispatch" || incoming.type === "queued-run.edit"
      ? (({ manualComposer: _m, ...msg }) => msg)(incoming)
      : incoming;
  return yield* ThreadMessageIntake.dispatchCommand(cmd, { managesProviders });
});

const awaitNativeFinalize = Effect.fnUntraced(function* (
  threadId: C.ThreadId,
  commandId: string,
  requireOutbox: boolean,
) {
  const outbox = yield* Effect.serviceOption(EffectOutboxV2);
  if (Option.isNone(outbox)) {
    if (requireOutbox) return yield* Effect.fail("Native deletion worker is unavailable.");
  } else yield* outbox.value.awaitSettled(`effect:${commandId}:provider-history.finalize`);
  const tm = yield* ThreadManagementService.ThreadManagementService;
  return Boolean((yield* tm.getThreadRecords(threadId, [])).thread.deletedAt);
});

export const awaitNativeThreadDeletion = Effect.fn("wsCustom.awaitNativeThreadDeletion")(function* (
  command: C.OrchestrationV2Command,
  result: Orchestrator.OrchestratorV2DispatchResult,
) {
  if (command.type !== "thread.delete") return;
  for (const { event } of result.storedEvents) {
    if (event.type !== "thread.metadata-updated" || !event.payload.nativeDeletionPending) continue;
    if (
      !(yield* awaitNativeFinalize(event.threadId, event.payload.nativeDeletionPending, false).pipe(
        Effect.orDie,
      ))
    ) {
      return yield* new Orchestrator.OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "The provider did not confirm native session deletion. T3 retained the conversation.",
      });
    }
  }
});

const acpDeleteFailed = (message: string, cause?: unknown) =>
  new C.AcpRegistryOperationError({
    reason: "session_delete_failed",
    message,
    ...(cause !== undefined ? { cause } : {}),
  });

export const deleteAcpRegistrySessionCustom = Effect.fn("wsCustom.deleteAcpRegistrySession")(
  function* (
    input: C.AcpRegistryDeleteSessionInput,
    currentSession: EnvironmentAuth.AuthenticatedSession,
  ) {
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const acpSessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const tm = yield* ThreadManagementService.ThreadManagementService;
    // Stage `thread.delete` inside `withSessionMutation` for imported ACP threads, then await outbox finalization outside the lock to avoid deadlock.
    const staged = yield* coordinator.withSessionMutation(
      Effect.gen(function* () {
        const project = yield* acpSessions.project(input.projectId);
        const { instance, manager } = yield* acpSessions.sessionManager(input.instanceId);
        if ((yield* instance.snapshot.getSnapshot).nativeSessions?.canDelete !== true)
          return yield* new C.AcpRegistryOperationError({
            reason: "session_delete_unsupported",
            message: "The ACP agent does not advertise session deletion.",
          });
        const idInput = {
          driver: instance.driverKind,
          instanceId: input.instanceId,
          sessionId: input.sessionId,
        };
        const threadId =
          (yield* acpSessions.findOwner(idInput)) ?? AcpRegistrySessions.importedThreadId(idInput);
        const imported = yield* tm
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              acpDeleteFailed("Could not inspect the imported ACP session mapping.", cause),
            ),
          );
        if (imported !== null) {
          if (
            imported.projectId !== input.projectId ||
            !currentSession.scopes.includes(C.AuthOrchestrationOperateScope)
          )
            return yield* acpDeleteFailed(
              "Deleting this session requires access to its T3 thread.",
            );
          const commandId = C.CommandId.make(
            `server:delete-native-session:${yield* (yield* SecureRandom.SecureRandom).uuidV4().pipe(Effect.orDie)}`,
          );
          yield* tm
            .dispatch({ type: "thread.delete", threadId, commandId })
            .pipe(
              Effect.mapError((cause) =>
                acpDeleteFailed("Could not delete the imported T3 thread.", cause),
              ),
            );
          return { threadId, commandId };
        }
        yield* manager.deleteSession({ cwd: project.workspaceRoot, sessionId: input.sessionId });
        return null;
      }),
    );
    if (staged) {
      yield* awaitNativeFinalize(staged.threadId, staged.commandId, true).pipe(
        Effect.flatMap((ok) =>
          ok ? Effect.void : Effect.fail("The provider did not confirm deletion."),
        ),
        Effect.mapError((cause) =>
          acpDeleteFailed("Native session deletion did not complete.", cause),
        ),
      );
    }
    return { deleted: true } as const;
  },
);

export const removeEmptyScratchOrWorktree = <E, R>(
  baseDir: string,
  targetPath: string,
  fallback: Effect.Effect<void, E, R>,
) =>
  removeEmptyScratchFolder({ baseDir, targetPath }).pipe(
    Effect.flatMap((ok) => (ok ? Effect.void : fallback)),
  );

export const makeRemainingCustomRpc = Effect.fn("wsCustom.makeRemainingCustomRpc")(function* (
  currentSession: EnvironmentAuth.AuthenticatedSession,
) {
  const tr = yield* Translation.ThreadTranslation;
  const traffic = yield* TrafficMonitorService.TrafficMonitorService;
  const metrics = yield* ThreadSessionMetricsQuery.ThreadSessionMetricsQuery;
  const rollover = yield* ContextRolloverService.ContextRolloverService;
  const ctxDetails = yield* ThreadContextDetailsQuery.ThreadContextDetailsQuery;
  const canOperate = currentSession.scopes.includes(C.AuthOrchestrationOperateScope);
  return {
    launchTranslation: tr.launch,
    handlers: {
      [C.WS_METHODS.threadTranslationObserve]: (input: Parameters<typeof tr.observe>[0]) =>
        tr.observe(input, canOperate),
      [C.WS_METHODS.threadTranslationControl]: tr.control,
      [C.ORCHESTRATION_V2_WS_METHODS.getThreadSessionMetrics]: metrics.getThreadSessionMetrics,
      [C.ORCHESTRATION_V2_WS_METHODS.setThreadPendingRollover]: rollover.setThreadPendingRollover,
      [C.ORCHESTRATION_V2_WS_METHODS.getThreadContextDetails]: ctxDetails.getThreadContextDetails,
      [C.WS_METHODS.serverGetTrafficSnapshot]: traffic.getSnapshot,
      [C.WS_METHODS.serverDiagnoseTraffic]: traffic.diagnose,
      [C.WS_METHODS.serverAcknowledgeTrafficAlerts]: traffic.acknowledgeAlerts,
      [C.WS_METHODS.serverResetTrafficCircuitBreaker]: traffic.resetCircuitBreaker,
    },
  };
});
