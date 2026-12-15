import {
  AuthOrchestrationOperateScope,
  type CommandId,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AgentSessionImporter } from "../../project/AgentSessionImporter.ts";
import type * as ProjectService from "../../project/ProjectService.ts";
import { ThreadTranslation } from "../../translation/ThreadTranslation.ts";
import type * as CheckpointService from "../CheckpointService.ts";
import * as ContextRolloverService from "../ContextRolloverService.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import type * as EventSink from "../EventSink.ts";
import * as NativeHistoryDeletion from "../NativeHistoryDeletion.ts";
import type * as Orchestrator from "../Orchestrator.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import * as ThreadContextDetailsQuery from "../ThreadContextDetailsQuery.ts";
import type * as ThreadManagementService from "../ThreadManagementService.ts";
import * as ThreadRetentionService from "../ThreadRetentionService.ts";
import * as ThreadSessionMetricsQuery from "../ThreadSessionMetricsQuery.ts";

export function makeCustomRuntimeLayers<E1, R1, E2, R2, E3, R3, E4, R4, E5, R5>(deps: {
  readonly layerThreadManagementProvided: Layer.Layer<
    ThreadManagementService.ThreadManagementService,
    E1,
    R1
  >;
  readonly layerEventSink: Layer.Layer<EventSink.EventSinkV2, E2, R2>;
  readonly layerOrchestratorProvided: Layer.Layer<Orchestrator.OrchestratorV2, E3, R3>;
  readonly layerCheckpointServiceProvided: Layer.Layer<
    CheckpointService.CheckpointServiceV2,
    E4,
    R4
  >;
  readonly layerProjectService: Layer.Layer<ProjectService.ProjectService, E5, R5>;
}) {
  const layerNativeHistoryDeletionProvided = NativeHistoryDeletion.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectStore.layer,
        deps.layerThreadManagementProvided,
        IdAllocator.layer,
        deps.layerEventSink,
        ThreadCommandExecutor.layer,
        EffectOutbox.layer,
      ),
    ),
  );
  const layerThreadRetentionProvided = ThreadRetentionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        deps.layerOrchestratorProvided,
        layerNativeHistoryDeletionProvided,
        deps.layerCheckpointServiceProvided,
      ),
    ),
  );
  const layerContextRolloverProvided = ContextRolloverService.layer.pipe(
    Layer.provide(Layer.mergeAll(deps.layerOrchestratorProvided, layerThreadRetentionProvided)),
  );
  return {
    layerEffectExecutorDeps: Layer.merge(
      layerNativeHistoryDeletionProvided,
      layerContextRolloverProvided,
    ),
    layerCoreExtras: Layer.mergeAll(
      layerThreadRetentionProvided,
      layerContextRolloverProvided,
      ThreadSessionMetricsQuery.layer,
    ),
    layerProductionExtras: Layer.merge(
      EffectOutbox.layer,
      ThreadContextDetailsQuery.layer.pipe(Layer.provide(deps.layerProjectService)),
    ),
  };
}

export const makeCustomEffectExecutor = Effect.gen(function* () {
  const nativeHistory = yield* NativeHistoryDeletion.NativeHistoryDeletion;
  const contextRollover = yield* ContextRolloverService.ContextRolloverService;
  return (
    threadId: ThreadId,
    commandId: CommandId,
    request: Extract<
      EffectOutbox.OrchestrationEffectRequestV2,
      {
        readonly type:
          | "provider-thread.rollover"
          | "provider-history.delete"
          | "provider-history.finalize";
      }
    >,
  ) =>
    request.type === "provider-thread.rollover"
      ? contextRollover.executeRollover({
          threadId,
          sourceProviderThreadId: request.sourceProviderThreadId,
          heldRunId: request.heldRunId,
        })
      : request.type === "provider-history.delete"
        ? nativeHistory.remove(threadId, commandId, request)
        : nativeHistory.finalize(threadId, commandId, request);
});

export const makeHttpCustomHooks = Effect.gen(function* () {
  const translation = Option.getOrUndefined(yield* Effect.serviceOption(ThreadTranslation));
  const importer = Option.getOrUndefined(yield* Effect.serviceOption(AgentSessionImporter));
  const canOperate = (session: { readonly scopes: ReadonlySet<string> }) =>
    session.scopes.has(AuthOrchestrationOperateScope);
  return {
    syncBound: (session: { readonly scopes: ReadonlySet<string> }, threadId: ThreadId) =>
      importer && canOperate(session)
        ? importer.syncBoundThread(threadId).pipe(Effect.ignore)
        : Effect.void,
    translateProjection: (
      session: { readonly scopes: ReadonlySet<string> },
      projection: OrchestrationV2ThreadProjection,
    ) =>
      translation
        ? translation.remote.projection(projection, canOperate(session))
        : Effect.succeed(projection),
    translateHistory: (
      session: { readonly scopes: ReadonlySet<string> },
      threadId: ThreadId,
      page: OrchestrationV2ThreadHistoryPage,
    ) =>
      translation
        ? translation.remote.history(threadId, page, canOperate(session))
        : Effect.succeed(page),
  };
});
