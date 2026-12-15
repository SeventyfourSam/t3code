import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AgentSessionSource,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import { CODEX_MODEL_SELECTION } from "../../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as AgentSessionImporter from "../AgentSessionImporter.ts";
import * as AgentSessionScanner from "../AgentSessionScanner.ts";
import { matchImportedMessages } from "../NativeHistoryEvents.ts";
import * as ProjectEnrichmentService from "../ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../ProjectFaviconResolver.ts";
import * as ProjectService from "../ProjectService.ts";
import * as RepositoryIdentityResolver from "../RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../T3ProjectFileLoader.ts";

const projectId = ProjectId.make("agent-session-import-project");
const timestamp = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(timestamp);
const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const persistence = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
).pipe(Layer.provideMerge(NodeCrypto.layerSecureRandom));

function candidate(
  modelSelection: typeof CODEX_MODEL_SELECTION,
  providerSessionId: string,
  provider: AgentSessionSource = "codex",
) {
  const providerInstanceId = modelSelection.instanceId;
  return {
    _tag: "Importable" as const,
    source: {
      provider,
      providerInstanceId,
      providerSessionId,
      filePath: `/tmp/${providerInstanceId}/${providerSessionId}.jsonl`,
      size: 100,
      mtimeMs: 2,
      device: 3,
      inode: 4,
      birthtimeMs: 1,
    },
    thread: {
      source: provider,
      providerInstanceId,
      providerSessionId,
      title: "Imported thread",
      model: modelSelection.model,
      createdAt: timestamp,
      updatedAt: timestamp,
      omittedMessageCount: 0,
      messages: [
        { role: "user" as const, text: "Fix it", createdAt: timestamp },
        { role: "assistant" as const, text: "Fixed", createdAt: timestamp },
      ],
    },
    worktree: null as { path: string; branch: string | null } | null,
  } satisfies AgentSessionScanner.AgentSessionRecentThread;
}

const importId = (source: ReturnType<typeof candidate>) =>
  ThreadId.make(`import:${source.source.providerInstanceId}:${source.source.providerSessionId}`);

const makeProviderMessage = (
  threadId: ThreadId,
  id: string,
  m: { readonly role: "user" | "assistant"; readonly text: string },
) => ({
  ...m,
  threadId,
  id: MessageId.make(id),
  createdAt: now,
  updatedAt: now,
  runId: null,
  nodeId: null,
  streaming: false,
  attachments: [],
  createdBy: m.role === "user" ? ("user" as const) : ("agent" as const),
  creationSource: "provider" as const,
});

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest("/workspace/project", {
    prefix: "t3-agent-importer-custom-",
  }).pipe(Layer.provide(layerNode));
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerSeedProject = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* store.apply({
        type: "project.created",
        eventId: EventId.make(`seed:project:${projectId}`),
        sequence: 1,
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: timestamp,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
    }),
  ).pipe(Layer.provide(layerProjectStore));
  const sinkLayer = Layer.fresh(EventSink.layerFromStores).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDatabase,
        layerProjectStore,
        CommandReceiptStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadViewers.layer,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(EventStore.EventStoreV2, events),
      ),
    ),
  );
  const settings = ServerSettings.layerTest();
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectStore,
        layerSeedProject,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        sinkLayer,
        Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(sinkLayer)),
        layerConfig,
        settings,
        ProjectEnrichmentService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              ProjectFaviconResolver.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    layerWorkspacePaths,
                    T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                    NodeServices.layer,
                  ),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(layerNode),
      ),
    ),
  );
  const layerAdapterRegistry =
    getAdapter === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([])
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: getAdapter,
            list: () => Effect.succeed([]),
          }),
        );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "agent-session-importer-custom" },
    layerAdapterRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const context = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerOrchestrator,
          layerProjectService,
          layerAdapterRegistry,
          sinkLayer,
          layerNode,
          layerDatabase,
          Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
          settings,
          Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
          Layer.succeed(
            ProjectionMaintenance.ProjectionMaintenanceV2,
            yield* ProjectionMaintenance.ProjectionMaintenanceV2,
          ),
          Layer.succeed(
            ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
          ),
          Layer.succeed(
            AgentSessionScanner.AgentSessionScanner,
            AgentSessionScanner.AgentSessionScanner.of({
              scan: Effect.die("unused"),
              recentThreads: () => Stream.fromIterable(candidates),
            }),
          ),
          Layer.succeed(
            ThreadCommandExecutor.ThreadCommandExecutor,
            yield* ThreadCommandExecutor.make,
          ),
        ),
      ),
    ),
  );
  const importer = Context.get(context, AgentSessionImporter.AgentSessionImporter);
  return {
    run: importer.importRecentAgentThreads({ projectId }),
    syncBoundThread: importer.syncBoundThread,
    followBoundThread: importer.followBoundThread,
  };
});

it("locates a truncated import without assigning repeated replies to the wrong turn", () => {
  const rows = ["prompt", "first answer", "second prompt", "second answer"].map((text, i) => ({
    text,
    role: i % 2 ? "assistant" : "user",
    id: i,
  }));
  expect(matchImportedMessages([rows[0]!, rows[3]!], rows)?.map((row) => row.id)).toEqual([0, 3]);
  expect(matchImportedMessages([rows[0]!, rows[1]!], [...rows, rows[1]!])).toBeUndefined();
});

it.effect("repairs a partial import before recording the advanced native cursor", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const original = candidate(CODEX_MODEL_SELECTION, "partial-retry");
    const threadId = importId(original);
    const importer = yield* makeImporter([original]);
    yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
    yield* sql`DROP TRIGGER fail_runtime`;
    expect(yield* runtimes.list()).toEqual([]);
    const continued = candidate(CODEX_MODEL_SELECTION, original.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );
    expect(yield* (yield* makeImporter([continued])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(yield* runtimes.list()).toHaveLength(1);
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map((m) => m.text),
    ).toEqual(["Fix it", "Fixed", "Continue outside T3", "Native continuation"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "opening a bound thread reconciles later native turns exactly once after it has runs",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const source = candidate(CODEX_MODEL_SELECTION, "external-turns");
      const threadId = importId(source);
      const rows = [...source.thread.messages];
      source.thread.messages.pop();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-mirror-" });
      const transcript = path.join(profile, "session.jsonl");
      yield* fs.writeFileString(transcript, "fixture");
      let absent = false;
      let currentProfile = profile;
      const adapter = {
        openSession: () =>
          Effect.succeed({
            readThreadSnapshot: ({
              providerThread,
            }: ProviderAdapter.ProviderAdapterReadThreadSnapshotInput) =>
              Effect.succeed({
                providerThread,
                runtimeRequests: [],
                transcriptPath: transcript,
                historyTools: [
                  {
                    afterMessageId: MessageId.make("item-2"),
                    nativeId: "external-cmd",
                    status: "completed",
                    detail: {
                      type: "command_execution",
                      input: "pwd",
                      output: "fixture",
                      exitCode: 0,
                    },
                  },
                ],
                historyProfile: currentProfile,
                ...(absent ? { historyMissing: true } : {}),
                retainedHistoryIds: rows.filter((_, i) => i % 2 === 1).map((_, i) => `turn-${i}`),
                nativeCursorByMessage: new Map(
                  rows.map((_, i) => [`item-${i}`, `turn-${Math.floor(i / 2)}`]),
                ),
                messages: rows.map((m, index) => makeProviderMessage(threadId, `item-${index}`, m)),
              }),
          }),
      } as unknown as ProviderAdapter.ProviderAdapter["Service"];
      const importer = yield* makeImporter([source], () => Effect.succeed(adapter));
      yield* importer.run;
      yield* importer.syncBoundThread(threadId);
      expect(
        (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map((m) => m.text),
      ).toEqual(["Fix it", "Fixed"]);
      for (const text of ["first external", "second external"]) {
        rows.push(
          { role: "user", text, createdAt: timestamp },
          { role: "assistant", text: "same reply", createdAt: timestamp },
        );
        yield* importer.syncBoundThread(threadId);
        yield* importer.syncBoundThread(threadId);
      }
      const projection = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
      expect(projection.runs.map((r) => r.ordinal)).toEqual([1, 2, 3]);
      expect(projection.messages).toHaveLength(6);
      expect(projection.messages.filter((m) => m.runId)).toHaveLength(6);
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
      expect(turnItems.filter((t) => t.type === "command_execution")).toMatchObject([
        { input: "pwd", output: "fixture" },
      ]);
      rows.splice(-2);
      yield* importer.syncBoundThread(threadId);
      const rewound = yield* projections.getThreadRecords(threadId, ["runs", "checkpoints"]);
      expect(rewound.runs.map((run) => run.status)).toEqual([
        "completed",
        "completed",
        "rolled_back",
      ]);
      expect(rewound.checkpoints.some((checkpoint) => checkpoint.status === "stale")).toBe(true);
      absent = true;
      yield* importer.syncBoundThread(threadId);
      expect((yield* projections.getThread(threadId)).deletedAt).toBeNull();
      yield* fs.remove(transcript);
      currentProfile = profile + "-other";
      yield* importer.syncBoundThread(threadId);
      expect((yield* projections.getThread(threadId)).deletedAt).toBeNull();
      currentProfile = profile;
      const sql = yield* SqlClient.SqlClient;
      const providerThreadId = (yield* projections.getThread(threadId)).activeProviderThreadId;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox
        (effect_id,command_id,thread_id,effect_type,payload_json,status,attempt_count,available_at,created_at,updated_at)
        VALUES ('fixture-rewind','fixture-rewind',${threadId},'provider-thread.rollback',json_object('providerThreadId',${providerThreadId}),'running',1,${timestamp},${timestamp},${timestamp})`;
      yield* importer.syncBoundThread(threadId);
      expect((yield* projections.getThread(threadId)).deletedAt).toBeNull();
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status='succeeded' WHERE effect_id='fixture-rewind'`;
      yield* importer.syncBoundThread(threadId);
      expect((yield* projections.getThread(threadId)).deletedAt).not.toBeNull();
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layer)),
    ),
);

it.effect(
  "followBoundThread ignores self-caused SQLite WAL events and still syncs real DB updates",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-follow-wal-" });
      const dbPath = path.join(dir, "session-1.db");
      const walPath = `${dbPath}-wal`;
      yield* fs.writeFileString(dbPath, "initial-db");

      const watchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const watchStarted = yield* Deferred.make<void>();
      let secondReadCompleted = false;
      const secondSyncRefreshed = yield* Deferred.make<void>();
      const customFs: FileSystem.FileSystem = {
        ...fs,
        stat: (target) =>
          fs
            .stat(target)
            .pipe(
              Effect.tap(() =>
                secondReadCompleted && target === dbPath
                  ? Deferred.succeed(secondSyncRefreshed, undefined)
                  : Effect.void,
              ),
            ),
        watch: (watchDir) =>
          watchDir === dir
            ? Stream.unwrap(
                Deferred.succeed(watchStarted, undefined).pipe(
                  Effect.as(Stream.fromQueue(watchEvents)),
                ),
              )
            : Stream.never,
      };

      const source = candidate(CODEX_MODEL_SELECTION, "session-1");
      const threadId = importId(source);
      let openCount = 0;
      const secondOpen = yield* Deferred.make<void>();
      const adapter = {
        openSession: () =>
          Effect.gen(function* () {
            openCount += 1;
            if (openCount === 2) yield* Deferred.succeed(secondOpen, undefined);
            yield* fs.writeFileString(walPath, "");
            yield* Queue.offer(watchEvents, { _tag: "Update", path: walPath });
            yield* fs.remove(walPath);
            yield* Queue.offer(watchEvents, { _tag: "Remove", path: walPath });
            return {
              readThreadSnapshot: ({
                providerThread,
              }: {
                providerThread: OrchestrationV2ProviderThread;
              }) => {
                if (openCount === 2) secondReadCompleted = true;
                return Effect.succeed({
                  providerThread,
                  transcriptPath: dbPath,
                  historyProfile: dbPath,
                  messages: source.thread.messages.map((m, index) =>
                    makeProviderMessage(threadId, `item-${index}`, m),
                  ),
                });
              },
            };
          }),
      } as unknown as ProviderAdapter.ProviderAdapter["Service"];

      const importer = yield* makeImporter([source], () => Effect.succeed(adapter));
      yield* importer.run;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* importer
            .followBoundThread(threadId)
            .pipe(Effect.provideService(FileSystem.FileSystem, customFs));
          yield* Deferred.await(watchStarted);
          expect(openCount).toBe(1);

          yield* fs.writeFileString(walPath, "");
          yield* Queue.offer(watchEvents, { _tag: "Update", path: walPath });
          yield* fs.remove(walPath);
          yield* Queue.offer(watchEvents, { _tag: "Remove", path: walPath });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("2 seconds");
          yield* Effect.yieldNow;
          expect(openCount).toBe(1);

          yield* fs.writeFileString(dbPath, "initial-db-plus-external-turn");
          yield* Queue.offer(watchEvents, { _tag: "Update", path: dbPath });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(secondOpen);
          yield* Deferred.await(secondSyncRefreshed);
          expect(openCount).toBe(2);

          yield* TestClock.adjust("2 seconds");
          yield* Effect.yieldNow;
          expect(openCount).toBe(2);
        }),
      );

      const reopenWatchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const reWatchStarted = yield* Deferred.make<void>();
      const reopenFs: FileSystem.FileSystem = {
        ...fs,
        watch: (watchDir) =>
          watchDir === dir
            ? Stream.unwrap(
                Deferred.succeed(reWatchStarted, undefined).pipe(
                  Effect.as(Stream.fromQueue(reopenWatchEvents)),
                ),
              )
            : Stream.never,
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* importer
            .followBoundThread(threadId)
            .pipe(Effect.provideService(FileSystem.FileSystem, reopenFs));
          yield* Deferred.await(reWatchStarted);
        }),
      );
      expect(openCount).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(persistence, NodeServices.layer))),
);

it.effect(
  "followBoundThread caches pathless ACP syncs during cooldown and avoids post-turn re-syncs",
  () =>
    Effect.gen(function* () {
      const source = candidate(CODEX_MODEL_SELECTION, "pathless-session-1");
      const threadId = importId(source);
      let openCount = 0;
      const firstOpenDone = yield* Deferred.make<void>();
      const secondOpenDone = yield* Deferred.make<void>();
      const adapter = {
        openSession: () =>
          Effect.sync(() => {
            openCount += 1;
            return {
              readThreadSnapshot: ({
                providerThread,
              }: {
                providerThread: OrchestrationV2ProviderThread;
              }) =>
                Effect.succeed({
                  providerThread,
                  messages: source.thread.messages.map((m, index) =>
                    makeProviderMessage(threadId, `pathless-item-${index}`, m),
                  ),
                }).pipe(
                  Effect.tap(() =>
                    openCount === 1
                      ? Deferred.succeed(firstOpenDone, undefined)
                      : Deferred.succeed(secondOpenDone, undefined),
                  ),
                ),
            };
          }),
      } as unknown as ProviderAdapter.ProviderAdapter["Service"];

      const importer = yield* makeImporter([source], () => Effect.succeed(adapter));
      yield* importer.run;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* importer.followBoundThread(threadId);
          yield* Deferred.await(firstOpenDone);
          yield* Effect.yieldNow;
          expect(openCount).toBe(1);
        }),
      );

      yield* TestClock.adjust("2 minutes");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* importer.followBoundThread(threadId);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("5 seconds");
          yield* Effect.yieldNow;
          expect(openCount).toBe(1);
        }),
      );

      yield* TestClock.adjust("4 minutes");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* importer.followBoundThread(threadId);
          yield* Deferred.await(secondOpenDone);
          yield* Effect.yieldNow;
          expect(openCount).toBe(2);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(persistence, NodeServices.layer))),
);
