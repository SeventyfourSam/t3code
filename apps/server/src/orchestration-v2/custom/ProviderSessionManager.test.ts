import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { layerRealGit } from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilities, codexViewedIdlePolicy } from "../Adapters/CodexAdapter.ts";
import * as CommandOutputHub from "../CommandOutputHub.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import * as ThreadViewers from "../ThreadViewers.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});

interface RuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>
  >;
}

const emptyState: RuntimeState = { openCount: 0, closeCount: 0, eventQueues: new Map() };

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(
    Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.HttpServer.of({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
        serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
      }),
    ),
  ),
  Layer.provide(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-psm-custom")),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function makeThreadCreatedEvent(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  threadId: ThreadId,
  now: DateTime.Utc,
) {
  return Effect.gen(function* () {
    return {
      id: yield* idAllocator.allocate.event({ threadId }),
      type: "thread.created" as const,
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project-psm-custom"),
        title: "Provider session manager custom",
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: idAllocator.derive.providerThread({
          driver: CODEX_DRIVER,
          nativeThreadId: "native-thread",
        }),
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    };
  });
}

function layerTest(input: {
  readonly state: Ref.Ref<RuntimeState>;
  readonly idleTimeoutMs: number;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly instanceIdentityRef?: Ref.Ref<object | undefined>;
  readonly registryChanges?: PubSub.PubSub<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly hasActiveUpstreamConnection?: Effect.Effect<boolean>;
}) {
  const unimplemented = (detail: string) =>
    Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver: CODEX_DRIVER, detail }));
  const baseAdapter = ProviderAdapter.ProviderAdapter.of({
    instanceId: modelSelection.instanceId,
    driver: CODEX_DRIVER,
    viewedIdlePolicy: codexViewedIdlePolicy,
    requiresInstallationWhileRunning: true,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (openInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          id: openInput.providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          driver: CODEX_DRIVER,
          status: "ready",
          cwd: runtimePolicy.cwd ?? process.cwd(),
          model: "gpt-5.4",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* Ref.update(input.state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(openInput.providerSessionId), events);
          return { ...current, openCount: current.openCount + 1, eventQueues };
        });
        yield* Effect.addFinalizer(() =>
          Ref.update(input.state, (current) => ({
            ...current,
            closeCount: current.closeCount + 1,
          })).pipe(
            Effect.andThen(
              input.unloads === undefined ? Effect.void : Queue.offer(input.unloads, "close"),
            ),
          ),
        );
        return {
          instanceId: modelSelection.instanceId,
          driver: CODEX_DRIVER,
          providerSessionId: openInput.providerSessionId,
          get providerSession() {
            return session;
          },
          events: Stream.fromQueue(events).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event.type === "provider_session.updated") session = event.providerSession;
              }),
            ),
            Stream.ensuring(
              input.eventStreamsEnded === undefined
                ? Effect.void
                : Queue.offer(input.eventStreamsEnded, openInput.providerSessionId),
            ),
          ),
          backgroundTasksEndWithProcess: true as const,
          ...(input.hasActiveUpstreamConnection === undefined
            ? {}
            : { hasActiveUpstreamConnection: input.hasActiveUpstreamConnection }),
          ensureThread: () => unimplemented("ensureThread"),
          resumeThread: (threadInput) => Effect.succeed(threadInput.providerThread),
          startTurn: () => Effect.void,
          resumeTurn: () => Effect.void,
          compactThread: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          unloadThread: ({ providerThread, archive }) =>
            input.unloads === undefined
              ? Effect.void
              : Queue.offer(
                  input.unloads,
                  `${archive === true ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot"),
          rollbackThread: () => unimplemented("rollbackThread"),
          forkThread: () => unimplemented("forkThread"),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  });

  const identityByAdapter = new WeakMap<ProviderAdapter.ProviderAdapter["Service"], object>();
  const layerRegistry =
    input.instanceIdentityRef === undefined && input.registryChanges === undefined
      ? ProviderAdapterRegistry.layerSingle(baseAdapter)
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              instanceId === baseAdapter.instanceId
                ? Effect.gen(function* () {
                    const wrapped: ProviderAdapter.ProviderAdapter["Service"] = { ...baseAdapter };
                    const currentIdentity =
                      input.instanceIdentityRef === undefined
                        ? undefined
                        : yield* Ref.get(input.instanceIdentityRef);
                    if (currentIdentity !== undefined) {
                      identityByAdapter.set(wrapped, currentIdentity);
                    }
                    return wrapped;
                  })
                : Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                  ),
            list: () => Effect.succeed([baseAdapter.instanceId]),
            ...(input.instanceIdentityRef === undefined
              ? {}
              : {
                  instanceIdentity: (instanceId) =>
                    instanceId === baseAdapter.instanceId
                      ? Ref.get(input.instanceIdentityRef!)
                      : Effect.undefined,
                  adapterInstanceIdentity: (resolved) => identityByAdapter.get(resolved),
                }),
            ...(input.registryChanges === undefined
              ? {}
              : { subscribeChanges: PubSub.subscribe(input.registryChanges) }),
          }),
        );

  const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const layerTestProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerRealGit),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provide(layerTestDatabase),
  );
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerTestEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(layerRealGit)),
    ),
  );
  const layerCommandOutputHub = CommandOutputHub.layer.pipe(
    Layer.provide(Layer.merge(layerTestEventSink, layerTestStores)),
  );

  return Layer.mergeAll(
    layerTestStores,
    layerTestEventSink,
    layerTestProjectService,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerTestMcpRegistry,
    McpProviderSessions.layer,
    ThreadCommandExecutor.layer,
    ProviderSessionManager.layerWithOptions({ idleTimeoutMs: input.idleTimeoutMs }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          layerCommandOutputHub,
          layerTestEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerTestMcpRegistry,
          layerTestStores,
          ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          layerTestProjectService,
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

it.effect(
  "ProviderSessionManagerV2 releases stale sessions when a provider instance is replaced and keeps them when identity is unchanged",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const instanceIdentityRef = yield* Ref.make<object | undefined>({ id: "instance-1" });
      const registryChanges = yield* PubSub.unbounded<void>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-instance-replace");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent(idAllocator, threadId, now)],
        });
        const firstRuntime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        yield* PubSub.publish(registryChanges, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        yield* Ref.set(instanceIdentityRef, { id: "instance-2" });
        yield* PubSub.publish(registryChanges, undefined);
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        const secondRuntime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.notStrictEqual(secondRuntime, firstRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            eventStreamsEnded,
            instanceIdentityRef,
            registryChanges,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps session and loaded thread alive while upstream connection is open, then closes once it drops",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const upstreamAlive = yield* Ref.make(true);
      const unloads = yield* Queue.unbounded<string>();

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-upstream-ws-keepalive");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent(idAllocator, threadId, now)],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const nativeThreadId = "native-upstream-ws";
        const providerThread: OrchestrationV2ProviderThread = {
          id: idAllocator.derive.providerThread({ driver: CODEX_DRIVER, nativeThreadId }),
          driver: CODEX_DRIVER,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver: CODEX_DRIVER, nativeId: nativeThreadId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        yield* runtime.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "server",
            messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const subscription = yield* runtime.subscribeEvents!();
        yield* Queue.offer((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "native-turn-upstream-1",
          }),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* subscription.events.pipe(Stream.runHead);

        yield* TestClock.adjust("5 minutes");
        assert.isTrue(Option.isNone(yield* Queue.poll(unloads)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        yield* Ref.set(upstreamAlive, false);
        yield* TestClock.adjust("30 seconds");
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 120_000,
            unloads,
            hasActiveUpstreamConnection: Ref.get(upstreamAlive),
          }),
        ),
      );
    }),
);
