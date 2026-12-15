/**
 * Custom dependency-injection composition hub imported by `runtimeLayer.ts`, `EffectWorker.ts`, and `http.ts`.
 * Assembles custom orchestration layers (`NativeHistoryDeletion`, `ThreadRetentionService`,
 * `ContextRolloverService`, `ThreadSessionMetricsQuery`, `ThreadContextDetailsQuery`), dispatches custom
 * outbox effects, and attaches optional HTTP projection/history translation and session-import sync hooks.
 */
import type * as C from "@t3tools/contracts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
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
  const layerNativeHistory = NativeHistoryDeletion.layer.pipe(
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
  const layerRetention = ThreadRetentionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        deps.layerOrchestratorProvided,
        layerNativeHistory,
        deps.layerCheckpointServiceProvided,
      ),
    ),
  );
  const layerRollover = ContextRolloverService.layer.pipe(
    Layer.provide(Layer.mergeAll(deps.layerOrchestratorProvided, layerRetention)),
  );
  // Split into executor deps, core extras (shared by tests), and production-only query/outbox layers.
  return {
    layerEffectExecutorDeps: Layer.merge(layerNativeHistory, layerRollover),
    layerCoreExtras: Layer.mergeAll(layerRetention, layerRollover, ThreadSessionMetricsQuery.layer),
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
    threadId: C.ThreadId,
    commandId: C.CommandId,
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

type ScopeSession = { readonly scopes: ReadonlySet<string> };

// Resolves ThreadTranslation and AgentSessionImporter optionally so lean test runtimes work without them.
export const makeHttpCustomHooks = Effect.gen(function* () {
  const translation = Option.getOrUndefined(yield* Effect.serviceOption(ThreadTranslation));
  const importer = Option.getOrUndefined(yield* Effect.serviceOption(AgentSessionImporter));
  const canOp = (s: ScopeSession) => s.scopes.has(AuthOrchestrationOperateScope);
  return {
    syncBound: (s: ScopeSession, threadId: C.ThreadId) =>
      importer && canOp(s) ? importer.syncBoundThread(threadId).pipe(Effect.ignore) : Effect.void,
    translateProjection: (s: ScopeSession, projection: C.OrchestrationV2ThreadProjection) =>
      translation
        ? translation.remote.projection(projection, canOp(s))
        : Effect.succeed(projection),
    translateHistory: (
      s: ScopeSession,
      threadId: C.ThreadId,
      page: C.OrchestrationV2ThreadHistoryPage,
    ) =>
      translation ? translation.remote.history(threadId, page, canOp(s)) : Effect.succeed(page),
  };
});
