import {
  AcpRegistryOperationError,
  AuthOrchestrationOperateScope,
  CommandId,
  ProviderSetupError,
  runtimeRequestAnswerTranslationId,
  type AcpRegistryDeleteSessionInput,
  type OrchestrationV2Command,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Translation from "../translation/ThreadTranslation.ts";
import { subscribeRemoteView } from "../translation/remoteView.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import { refreshInstanceQuota } from "../usage/custom/UsageLimitSourcesCustom.ts";

export class CurrentSessionCanOperate extends Context.Reference<boolean>(
  "t3/custom/CurrentSessionCanOperate",
  { defaultValue: () => false },
) {}

export const refreshUsageOnlyProviders = Effect.fn("wsCustom.refreshUsageOnlyProviders")(
  function* (input: { readonly instanceId?: ProviderInstanceId | undefined }) {
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
    const selected = (yield* providerInstances.listInstances).filter(
      (instance) => input.instanceId === undefined || instance.instanceId === input.instanceId,
    );
    yield* Effect.forEach(
      selected,
      (instance) =>
        refreshInstanceQuota(
          instance,
          input.instanceId ? usageLimitSources.refreshForInstance : undefined,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId: instance.instanceId,
                operation: "refresh",
                detail: "Could not refresh subscription limits.",
                cause,
              }),
          ),
        ),
      { concurrency: 3, discard: true },
    );
    if (!input.instanceId) yield* usageLimitSources.refresh;
    return { providers: [] };
  },
);

export const syncBoundThreadOnRead = Effect.fn("wsCustom.syncBoundThreadOnRead")(function* (
  threadId: ThreadId,
) {
  const canOperate = yield* CurrentSessionCanOperate;
  const importer = yield* Effect.serviceOption(AgentSessionImporter.AgentSessionImporter);
  if (canOperate && Option.isSome(importer)) {
    yield* importer.value.syncBoundThread(threadId).pipe(Effect.ignore);
  }
});

export const translateProjectionOnRead = Effect.fn("wsCustom.translateProjectionOnRead")(function* <
  S extends { readonly projection: OrchestrationV2ThreadProjection },
>(snapshot: S) {
  const translation = yield* Effect.serviceOption(Translation.ThreadTranslation);
  if (Option.isNone(translation)) return snapshot;
  const canOperate = yield* CurrentSessionCanOperate;
  const projection = yield* translation.value.remote.projection(snapshot.projection, canOperate);
  return { ...snapshot, projection };
});

export const subscribeThreadWithCustomHooks = Effect.fn("wsCustom.subscribeThreadWithCustomHooks")(
  function* <E, R>(
    input: OrchestrationV2SubscribeThreadInput,
    subscribeBase: (
      input: OrchestrationV2SubscribeThreadInput,
    ) => Effect.Effect<Stream.Stream<OrchestrationV2ThreadStreamItem, E>, E, R>,
  ) {
    const canOperate = yield* CurrentSessionCanOperate;
    const importer = yield* Effect.serviceOption(AgentSessionImporter.AgentSessionImporter);
    if (canOperate && Option.isSome(importer)) {
      yield* importer.value.followBoundThread(input.threadId);
    }
    const translationOption = yield* Effect.serviceOption(Translation.ThreadTranslation);
    if (
      Option.isNone(translationOption) ||
      input.separateTranslations ||
      !(yield* translationOption.value.isClaudeThread(input.threadId))
    ) {
      return yield* subscribeBase(input);
    }
    const { afterSequence: _after, ...fromSnapshot } = input;
    const translation = translationOption.value;
    return subscribeRemoteView(
      translation.remoteUpdates(input.threadId),
      Stream.unwrap(subscribeBase(fromSnapshot)).pipe(
        Stream.mapEffect((frame) => translation.remote.frame(input.threadId, frame, canOperate)),
      ),
    );
  },
);

export const dispatchClientMessageWithCustomHooks = Effect.fn(
  "wsCustom.dispatchClientMessageWithCustomHooks",
)(function* (incoming: OrchestrationV2Command, managesProviders: boolean) {
  const translationOption = yield* Effect.serviceOption(Translation.ThreadTranslation);
  if (Option.isSome(translationOption)) {
    const translation = translationOption.value;
    if (incoming.type === "thread.stop" || incoming.type === "run.interrupt") {
      yield* translation.cancelPending(incoming.threadId);
    }
    if (incoming.type === "thread.user-input.dismiss") {
      yield* translation.cancelPending(
        incoming.threadId,
        runtimeRequestAnswerTranslationId(incoming.requestId),
      );
    }
    if (
      incoming.type === "message.dispatch" ||
      incoming.type === "queued-run.edit" ||
      incoming.type === "runtime-request.respond" ||
      (incoming.type === "thread.create" && incoming.initialMessage !== undefined) ||
      (incoming.type === "thread.metadata.update" && incoming.continuation !== undefined)
    ) {
      const translated = yield* translation.dispatch(incoming, managesProviders);
      if (translated !== undefined) return translated;
    }
  }
  if (incoming.type === "message.dispatch" || incoming.type === "queued-run.edit") {
    const { manualComposer: _manual, ...message } = incoming;
    return yield* ThreadMessageIntake.dispatchCommand(message, { managesProviders });
  }
  return yield* ThreadMessageIntake.dispatchCommand(incoming, { managesProviders });
});

export const awaitNativeThreadDeletion = Effect.fn("wsCustom.awaitNativeThreadDeletion")(function* (
  command: Extract<OrchestrationV2Command, { type: "thread.delete" }>,
  result: Orchestrator.OrchestratorV2DispatchResult,
) {
  const historyOutbox = yield* Effect.serviceOption(EffectOutboxV2);
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  for (const { event } of result.storedEvents) {
    if (event.type !== "thread.metadata-updated" || !event.payload.nativeDeletionPending) continue;
    const pending = event.payload.nativeDeletionPending;
    if (Option.isSome(historyOutbox)) {
      yield* historyOutbox.value.awaitSettled(`effect:${pending}:provider-history.finalize`);
    }
    const { thread } = yield* threadManagement.getThreadRecords(event.threadId, []);
    if (!thread.deletedAt) {
      return yield* new Orchestrator.OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "The provider did not confirm native session deletion. T3 retained the conversation.",
      });
    }
  }
});

export const deleteAcpRegistrySessionCustom = Effect.fn("wsCustom.deleteAcpRegistrySession")(
  function* (
    input: AcpRegistryDeleteSessionInput,
    currentSession: EnvironmentAuth.AuthenticatedSession,
  ) {
    const acpRegistryRuntimeCoordinator =
      yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const acpRegistrySessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const staged = yield* acpRegistryRuntimeCoordinator.withSessionMutation(
      Effect.gen(function* () {
        const project = yield* acpRegistrySessions.project(input.projectId);
        const { instance, manager } = yield* acpRegistrySessions.sessionManager(input.instanceId);
        const snapshot = yield* instance.snapshot.getSnapshot;
        if (snapshot.nativeSessions?.canDelete !== true) {
          return yield* new AcpRegistryOperationError({
            reason: "session_delete_unsupported",
            message: "The ACP agent does not advertise session deletion.",
          });
        }
        const idInput = {
          driver: instance.driverKind,
          instanceId: input.instanceId,
          sessionId: input.sessionId,
        };
        const threadId =
          (yield* acpRegistrySessions.findOwner(idInput)) ??
          AcpRegistrySessions.importedThreadId(idInput);
        const importedThread = yield* threadManagement.getThreadShell(threadId).pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "session_delete_failed",
                message: "Could not inspect the imported ACP session mapping.",
                cause,
              }),
          ),
        );
        if (importedThread !== null) {
          if (
            importedThread.projectId !== input.projectId ||
            !currentSession.scopes.includes(AuthOrchestrationOperateScope)
          ) {
            return yield* new AcpRegistryOperationError({
              reason: "session_delete_failed",
              message: "Deleting this session requires access to its T3 thread.",
            });
          }
          const random = yield* SecureRandom.SecureRandom;
          const commandId = CommandId.make(
            `server:delete-native-session:${yield* random.uuidV4().pipe(Effect.orDie)}`,
          );
          yield* threadManagement.dispatch({ type: "thread.delete", threadId, commandId }).pipe(
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "session_delete_failed",
                  message: "Could not delete the imported T3 thread.",
                  cause,
                }),
            ),
          );
          return { threadId, commandId };
        }
        yield* manager.deleteSession({ cwd: project.workspaceRoot, sessionId: input.sessionId });
        return null;
      }),
    );
    if (staged) {
      yield* Effect.gen(function* () {
        const outbox = yield* Effect.serviceOption(EffectOutboxV2);
        if (Option.isNone(outbox)) {
          return yield* Effect.fail("Native deletion worker is unavailable.");
        }
        yield* outbox.value.awaitSettled(`effect:${staged.commandId}:provider-history.finalize`);
        const { thread } = yield* threadManagement.getThreadRecords(staged.threadId, []);
        if (!thread.deletedAt) {
          return yield* Effect.fail("The provider did not confirm deletion.");
        }
      }).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_delete_failed",
              message: "Native session deletion did not complete.",
              cause,
            }),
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
  ManagedProjectFolders.removeEmptyScratchFolder({ baseDir, targetPath }).pipe(
    Effect.flatMap((removed) => (removed ? Effect.void : fallback)),
  );
