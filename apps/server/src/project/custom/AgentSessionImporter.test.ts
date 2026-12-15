import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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
import { CODEX_MODEL_SELECTION } from "../../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AgentSessionImporter from "../AgentSessionImporter.ts";
import * as AgentSessionScanner from "../AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../ManagedProjectFolders.ts";
import { matchImportedMessages } from "../NativeHistoryEvents.ts";
import * as ProjectService from "../ProjectService.ts";
import { removeEmptyScratchFolder } from "./projectCustom.ts";

const projectId = C.ProjectId.make("agent-session-import-project");
const ts = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(ts);
const persistence = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProviderSessionRuntime.layer,
  ProjectionMaintenance.layer,
  IdAllocator.layer,
).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

const candidate = (sid: string) =>
  ({
    _tag: "Importable" as const,
    source: {
      provider: "codex" as C.AgentSessionSource,
      providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
      providerSessionId: sid,
      filePath: `/tmp/${CODEX_MODEL_SELECTION.instanceId}/${sid}.jsonl`,
      size: 100,
      mtimeMs: 2,
      device: 3,
      inode: 4,
      birthtimeMs: 1,
    },
    thread: {
      source: "codex" as C.AgentSessionSource,
      providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
      providerSessionId: sid,
      title: "Imported thread",
      model: CODEX_MODEL_SELECTION.model,
      createdAt: ts,
      updatedAt: ts,
      omittedMessageCount: 0,
      messages: [
        { role: "user" as const, text: "Fix it", createdAt: ts },
        { role: "assistant" as const, text: "Fixed", createdAt: ts },
      ],
    },
    worktree: null as { path: string; branch: string | null } | null,
  }) satisfies AgentSessionScanner.AgentSessionRecentThread;

const importId = (c: ReturnType<typeof candidate>) =>
  C.ThreadId.make(`import:${c.source.providerInstanceId}:${c.source.providerSessionId}`);
const makeMsg = (
  threadId: C.ThreadId,
  id: string,
  m: { readonly role: "user" | "assistant"; readonly text: string },
) => ({
  ...m,
  threadId,
  id: C.MessageId.make(id),
  createdAt: now,
  updatedAt: now,
  runId: null,
  nodeId: null,
  streaming: false,
  attachments: [],
  createdBy: m.role === "user" ? ("user" as const) : ("agent" as const),
  creationSource: "provider" as const,
});
const makeAdapter = <E = never>(
  readSnap: (pt: C.OrchestrationV2ProviderThread) => Effect.Effect<unknown>,
  onOpen: Effect.Effect<void, E> = Effect.void as Effect.Effect<void, E>,
) =>
  ({
    openSession: () =>
      onOpen.pipe(
        Effect.as({
          readThreadSnapshot: ({
            providerThread,
          }: {
            providerThread: C.OrchestrationV2ProviderThread;
          }) => readSnap(providerThread),
        }),
      ),
  }) as unknown as ProviderAdapter.ProviderAdapter["Service"];
const makeWatchFs = (
  fs: FileSystem.FileSystem,
  dir: string,
  started: Deferred.Deferred<void>,
  events: Queue.Queue<FileSystem.WatchEvent>,
  onStat?: (t: string) => Effect.Effect<void>,
): FileSystem.FileSystem => ({
  ...fs,
  ...(onStat ? { stat: (t) => fs.stat(t).pipe(Effect.tap(() => onStat(t))) } : {}),
  watch: (d) =>
    d === dir
      ? Stream.unwrap(
          Deferred.succeed(started, undefined).pipe(Effect.as(Stream.fromQueue(events))),
        )
      : Stream.never,
});
const tick = (d: "2 seconds" | "5 seconds" = "2 seconds") =>
  Effect.yieldNow.pipe(Effect.andThen(TestClock.adjust(d)), Effect.andThen(Effect.yieldNow));

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  adapter?: ProviderAdapter.ProviderAdapter["Service"],
) {
  const shared = yield* Effect.context<
    | SqlClient.SqlClient
    | IdAllocator.IdAllocatorV2
    | ProjectionMaintenance.ProjectionMaintenanceV2
    | ProviderSessionRuntime.ProviderSessionRuntimeRepository
  >();
  const dbLayer = Layer.succeed(SqlClient.SqlClient, Context.get(shared, SqlClient.SqlClient));
  const adapters =
    adapter === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([])
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: () => Effect.succeed(adapter),
            list: () => Effect.succeed([]),
          }),
        );
  const ctx = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProviderReplayHarness.layerWithRegistry(
            { name: "agent-session-importer-custom" },
            adapters,
            { databaseLayer: dbLayer, runEffectWorker: false },
          ),
          adapters,
          Layer.succeedContext(shared),
          ServerSettings.layerTest(),
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ProjectService.ProjectService, {
            getById: () =>
              Effect.succeedSome({ id: projectId, workspaceRoot: "/workspace/project" }),
          } as unknown as ProjectService.ProjectService["Service"]),
          Layer.succeed(
            AgentSessionScanner.AgentSessionScanner,
            AgentSessionScanner.AgentSessionScanner.of({
              scan: Effect.die("unused"),
              recentThreads: () => Stream.fromIterable(candidates),
            }),
          ),
        ),
      ),
    ),
  );
  const imp = Context.get(ctx, AgentSessionImporter.AgentSessionImporter);
  return {
    run: imp.importRecentAgentThreads({ projectId }),
    syncBoundThread: imp.syncBoundThread,
    followBoundThread: imp.followBoundThread,
  };
});

it("locates a truncated import without assigning repeated replies to the wrong turn", () => {
  const rows = ["prompt", "first answer", "second prompt", "second answer"].map((text, id) => ({
    text,
    role: id % 2 ? "assistant" : "user",
    id,
  }));
  expect(matchImportedMessages([rows[0]!, rows[3]!], rows)?.map((r) => r.id)).toEqual([0, 3]);
  expect(matchImportedMessages([rows[0]!, rows[1]!], [...rows, rows[1]!])).toBeUndefined();
});

it.effect("repairs a partial import before recording the advanced native cursor", () =>
  Effect.gen(function* () {
    const [sql, projections, runtimes] = [
      yield* SqlClient.SqlClient,
      yield* ProjectionStore.ProjectionStoreV2,
      yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
    ];
    const orig = candidate("partial-retry");
    const threadId = importId(orig);
    const importer = yield* makeImporter([orig]);
    yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
    yield* sql`DROP TRIGGER fail_runtime`;
    expect(yield* runtimes.list()).toEqual([]);
    const cont = candidate(orig.source.providerSessionId);
    Object.assign(cont.source, { size: 200, mtimeMs: 3 });
    cont.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: ts },
      { role: "assistant", text: "Native continuation", createdAt: ts },
    );
    expect(yield* (yield* makeImporter([cont])).run).toEqual({ importedCount: 0, skippedCount: 0 });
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
      const [projections, fs, path] = [
        yield* ProjectionStore.ProjectionStoreV2,
        yield* FileSystem.FileSystem,
        yield* Path.Path,
      ];
      const source = candidate("external-turns");
      const threadId = importId(source);
      const rows = [...source.thread.messages];
      source.thread.messages.pop();
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-mirror-" });
      const transcript = path.join(profile, "session.jsonl");
      yield* fs.writeFileString(transcript, "fixture");
      let absent = false;
      let currentProfile = profile;
      const adapter = makeAdapter((providerThread) =>
        Effect.succeed({
          providerThread,
          runtimeRequests: [],
          transcriptPath: transcript,
          historyTools: [
            {
              afterMessageId: C.MessageId.make("item-2"),
              nativeId: "external-cmd",
              status: "completed",
              detail: { type: "command_execution", input: "pwd", output: "fixture", exitCode: 0 },
            },
          ],
          historyProfile: currentProfile,
          ...(absent ? { historyMissing: true } : {}),
          retainedHistoryIds: rows.filter((_, i) => i % 2 === 1).map((_, i) => `turn-${i}`),
          nativeCursorByMessage: new Map(
            rows.map((_, i) => [`item-${i}`, `turn-${Math.floor(i / 2)}`]),
          ),
          messages: rows.map((m, i) => makeMsg(threadId, `item-${i}`, m)),
        }),
      );

      const imp = yield* makeImporter([source], adapter);
      yield* imp.run;
      yield* imp.syncBoundThread(threadId);
      expect(
        (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map((m) => m.text),
      ).toEqual(["Fix it", "Fixed"]);
      for (const text of ["first external", "second external"]) {
        rows.push(
          { role: "user", text, createdAt: ts },
          { role: "assistant", text: "same reply", createdAt: ts },
        );
        yield* imp.syncBoundThread(threadId);
        yield* imp.syncBoundThread(threadId);
      }
      const proj = yield* projections.getThreadRecords(threadId, ["runs", "messages", "turnItems"]);
      expect([
        proj.runs.map((r) => r.ordinal),
        proj.messages.length,
        proj.messages.filter((m) => m.runId).length,
      ]).toEqual([[1, 2, 3], 6, 6]);
      expect(proj.turnItems.filter((t) => t.type === "command_execution")).toMatchObject([
        { input: "pwd", output: "fixture" },
      ]);

      rows.splice(-2);
      yield* imp.syncBoundThread(threadId);
      const rewound = yield* projections.getThreadRecords(threadId, ["runs", "checkpoints"]);
      expect([
        rewound.runs.map((r) => r.status),
        rewound.checkpoints.some((c) => c.status === "stale"),
      ]).toEqual([["completed", "completed", "rolled_back"], true]);

      const checkDeleted = (yes: boolean) =>
        imp.syncBoundThread(threadId).pipe(
          Effect.andThen(projections.getThread(threadId)),
          Effect.tap((th) =>
            Effect.sync(() =>
              yes ? expect(th.deletedAt).not.toBeNull() : expect(th.deletedAt).toBeNull(),
            ),
          ),
        );
      absent = true;
      yield* checkDeleted(false);
      yield* fs.remove(transcript);
      currentProfile = `${profile}-other`;
      yield* checkDeleted(false);
      currentProfile = profile;
      const sql = yield* SqlClient.SqlClient;
      const ptId = (yield* projections.getThread(threadId)).activeProviderThreadId;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox (effect_id,command_id,thread_id,effect_type,payload_json,status,attempt_count,available_at,created_at,updated_at) VALUES ('fixture-rewind','fixture-rewind',${threadId},'provider-thread.rollback',json_object('providerThreadId',${ptId}),'running',1,${ts},${ts},${ts})`;
      yield* checkDeleted(false);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status='succeeded' WHERE effect_id='fixture-rewind'`;
      yield* checkDeleted(true);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "followBoundThread ignores self-caused SQLite WAL events and still syncs real DB updates",
  () =>
    Effect.gen(function* () {
      const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-follow-wal-" });
      const dbPath = path.join(dir, "session-1.db");
      const walPath = `${dbPath}-wal`;
      yield* fs.writeFileString(dbPath, "initial-db");
      const watchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const [watchStarted, secondSyncRefreshed, secondOpen] = [
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
      ];
      let secondReadCompleted = false;
      let openCount = 0;
      const emitWalChurn = Effect.gen(function* () {
        yield* fs.writeFileString(walPath, "");
        yield* Queue.offer(watchEvents, { _tag: "Update", path: walPath });
        yield* fs.remove(walPath);
        yield* Queue.offer(watchEvents, { _tag: "Remove", path: walPath });
      });

      const source = candidate("session-1");
      const threadId = importId(source);
      const adapter = makeAdapter(
        (providerThread) => {
          if (openCount === 2) secondReadCompleted = true;
          return Effect.succeed({
            providerThread,
            transcriptPath: dbPath,
            historyProfile: dbPath,
            messages: source.thread.messages.map((m, i) => makeMsg(threadId, `item-${i}`, m)),
          });
        },
        Effect.gen(function* () {
          if (++openCount === 2) yield* Deferred.succeed(secondOpen, undefined);
          yield* emitWalChurn;
        }),
      );

      const imp = yield* makeImporter([source], adapter);
      yield* imp.run;
      const customFs = makeWatchFs(fs, dir, watchStarted, watchEvents, (t) =>
        secondReadCompleted && t === dbPath
          ? Deferred.succeed(secondSyncRefreshed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* imp
            .followBoundThread(threadId)
            .pipe(Effect.provideService(FileSystem.FileSystem, customFs));
          yield* Deferred.await(watchStarted);
          expect(openCount).toBe(1);
          yield* emitWalChurn;
          yield* tick();
          expect(openCount).toBe(1);
          yield* fs.writeFileString(dbPath, "initial-db-plus-external-turn");
          yield* Queue.offer(watchEvents, { _tag: "Update", path: dbPath });
          yield* tick();
          yield* Deferred.await(secondOpen);
          yield* Deferred.await(secondSyncRefreshed);
          expect(openCount).toBe(2);
          yield* tick();
          expect(openCount).toBe(2);
        }),
      );

      const reWatchStarted = yield* Deferred.make<void>();
      const reopenFs = makeWatchFs(
        fs,
        dir,
        reWatchStarted,
        yield* Queue.unbounded<FileSystem.WatchEvent>(),
      );
      yield* Effect.scoped(
        imp
          .followBoundThread(threadId)
          .pipe(
            Effect.provideService(FileSystem.FileSystem, reopenFs),
            Effect.andThen(Deferred.await(reWatchStarted)),
          ),
      );
      expect(openCount).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "followBoundThread caches pathless ACP syncs during cooldown and avoids post-turn re-syncs",
  () =>
    Effect.gen(function* () {
      const source = candidate("pathless-session-1");
      const threadId = importId(source);
      let openCount = 0;
      const [firstDone, secondDone] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const adapter = makeAdapter(
        (providerThread) =>
          Effect.succeed({
            providerThread,
            messages: source.thread.messages.map((m, i) =>
              makeMsg(threadId, `pathless-item-${i}`, m),
            ),
          }).pipe(
            Effect.tap(() => Deferred.succeed(openCount === 1 ? firstDone : secondDone, undefined)),
          ),
        Effect.sync(() => void (openCount += 1)),
      );

      const imp = yield* makeImporter([source], adapter);
      yield* imp.run;
      const follow = (after: Effect.Effect<unknown>) =>
        Effect.scoped(imp.followBoundThread(threadId).pipe(Effect.andThen(after)));
      yield* follow(Deferred.await(firstDone).pipe(Effect.andThen(Effect.yieldNow)));
      expect(openCount).toBe(1);
      yield* TestClock.adjust("2 minutes");
      yield* follow(tick("5 seconds"));
      expect(openCount).toBe(1);
      yield* TestClock.adjust("4 minutes");
      yield* follow(Deferred.await(secondDone).pipe(Effect.andThen(Effect.yieldNow)));
      expect(openCount).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("removeEmptyScratchFolder deletes empty scratch children and keeps non-empty ones", () =>
  Effect.gen(function* () {
    const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const scratchRoot = ManagedProjectFolders.scratchFolderRoot(baseDir, path);
    const [empty, nonEmpty, outside] = [
      path.join(scratchRoot, "2026-12-05-empty-12345678"),
      path.join(scratchRoot, "2026-12-05-files-87654321"),
      path.join(baseDir, "other", "worktree"),
    ];
    for (const d of [empty, nonEmpty, outside]) yield* fs.makeDirectory(d, { recursive: true });
    yield* fs.writeFileString(path.join(nonEmpty, "notes.txt"), "keep");
    for (const [targetPath, handled, exists] of [
      [empty, true, false],
      [nonEmpty, true, true],
      [outside, false, true],
    ] as const) {
      assert.equal(yield* removeEmptyScratchFolder({ baseDir, targetPath }), handled);
      assert.equal(yield* fs.exists(targetPath), exists);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
