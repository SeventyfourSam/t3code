import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { layerNoTaskFolders } from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as ServerSourceControlHost from "../../sourceControl/ServerSourceControlHost.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapter.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";

const antigravityInstanceId = ProviderInstanceId.make("antigravity_test");
const antigravityDriver = ProviderDriverKind.make("antigravity");
const deleteNativeHistory = vi.fn((_input: { cwd: string; nativeId: string }) => Effect.void);

const antigravityProviderInstance: ProviderInstance = {
  instanceId: antigravityInstanceId,
  driverKind: antigravityDriver,
  continuationIdentity: { driverKind: antigravityDriver, continuationKey: "antigravity:test" },
  displayName: "Antigravity test",
  enabled: true,
  deleteNativeHistory,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: antigravityInstanceId,
    driver: antigravityDriver,
    getCapabilities: () =>
      Effect.succeed({
        ...CodexProviderCapabilities,
        turns: { ...CodexProviderCapabilities.turns, supportsNativeGoals: true },
      }),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("sessions are not used by native deletion test"),
  } as ProviderAdapter.ProviderAdapter["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
};

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-custom-",
}).pipe(Layer.provide(NodeServices.layer));
const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const layerGitVcsDriverTest = GitVcsDriver.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(NodeServices.layer),
);
const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(layerServerConfig),
  Layer.provide(NodeServices.layer),
);
const layerSourceControlProviderRegistryTest = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(SourceControlBuiltInDrivers.layer),
  Layer.provide(ServerSourceControlHost.layer),
  Layer.provide(layerVcsDriverRegistryTest),
  Layer.provide(layerVcsProcess),
  Layer.provide(layerGitVcsDriverTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(FeatureFlags.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);
const layerWorkspacePathsNoop = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});
const layerProjectEnrichmentNoop = Layer.succeed(
  ProjectEnrichmentService.ProjectEnrichmentService,
  {
    peek: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    request: () => Effect.void,
    readRepositoryIdentity: () => Effect.succeed(null),
    getAvailable: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.never,
  },
);
const layerPlatformTest = Layer.mergeAll(
  Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
    runForThread: () => Effect.succeed({ status: "no-script" }),
  }),
  layerSourceControlProviderRegistryTest,
  layerGitVcsDriverTest,
  layerVcsDriverRegistryTest,
  layerProjectEnrichmentNoop,
  layerWorkspacePathsNoop,
  FeatureFlags.layer,
  FetchHttpClient.layer,
  WorktreeSetupTracker.layer,
  ProjectCloneTracker.layer.pipe(
    Layer.provide(
      SourceControlRepositoryService.layer.pipe(
        Layer.provide(layerGitVcsDriverTest),
        Layer.provide(layerSourceControlProviderRegistryTest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provide(layerServerConfig),
);

const layerNativeDeletionTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerEventInfrastructure,
  EffectOutbox.layer,
  ProjectionStore.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(
    RuntimeLayer.layerProjectService.pipe(
      Layer.provide(layerProjectEnrichmentNoop),
      Layer.provide(layerWorkspacePathsNoop),
      Layer.provide(layerGitVcsDriverTest),
    ),
  ),
  Layer.provide(
    Layer.merge(
      GitWorkflow.layerGitOnly.pipe(
        Layer.provide(layerGitVcsDriverTest),
        Layer.provide(layerVcsDriverRegistryTest),
        Layer.provide(NodeServices.layer),
      ),
      layerNoTaskFolders,
    ),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcsDriverRegistryTest))),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(
    Layer.merge(
      ModelManifest.layerTest,
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) =>
          Effect.succeed(
            instanceId === antigravityInstanceId ? antigravityProviderInstance : undefined,
          ),
        listInstances: Effect.succeed([antigravityProviderInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
  ),
  Layer.provideMerge(layerPlatformTest),
);

it.layer(layerNativeDeletionTest)("runtimeLayer native deletion custom", (it) => {
  it.effect(
    "preserves the thread on unverified native deletion and purges after a verified retry",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("native-deletion-project");
        const threadId = ThreadId.make("native-deletion-thread");
        const cwd = "/workspace/native-deletion-test";
        const nativeId = "native-deletion-session";
        const model = { instanceId: antigravityInstanceId, model: "test" };
        yield* (yield* ProjectService.ProjectService).create({
          commandId: CommandId.make("native-delete-project-create"),
          projectId,
          title: "History",
          workspaceRoot: cwd,
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          threadId,
          projectId,
          commandId: CommandId.make("native-delete-create"),
          title: "History survives a failed native deletion",
          modelSelection: model,
          createdBy: "user",
          creationSource: "web",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const at = yield* DateTime.now;
        for (const strength of ["weak", "strong"] as const) {
          yield* sink.write({
            events: [
              {
                type: "provider-thread.updated",
                threadId,
                id: EventId.make(`native-delete-binding:${strength}`),
                occurredAt: at,
                payload: {
                  id: ProviderThreadId.make("native-delete-binding"),
                  driver: antigravityDriver,
                  providerInstanceId: antigravityInstanceId,
                  providerSessionId: null,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver: antigravityDriver, nativeId, strength },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: at,
                  updatedAt: at,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "thread.delete",
            threadId,
            commandId: CommandId.make(`native-delete:${strength}`),
          });
          yield* worker.drain();
          if (strength === "weak") {
            for (const delay of [100, 200, 400, 800]) {
              yield* TestClock.adjust(delay);
              yield* worker.drain();
            }
          }
          const view = yield* orchestrator.getThreadProjection(threadId);
          if (strength === "weak") {
            assert.isNull(view.thread.deletedAt);
            assert.isUndefined(view.thread.nativeDeletionPending);
            assert.isTrue(
              view.turnItems.some(
                (item) => item.type === "system_notice" && item.status === "failed",
              ),
            );
            assert.isFalse(
              deleteNativeHistory.mock.calls.some(([call]) => call.nativeId === nativeId),
            );
          } else {
            assert.isNotNull(view.thread.deletedAt);
            assert.deepEqual(
              deleteNativeHistory.mock.calls.filter(([call]) => call.nativeId === nativeId),
              [[{ nativeId, cwd }]],
            );
          }
        }
      }),
  );
});
