import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import { makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as PA from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as PF from "../../../testkit/PersistenceFixtures.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import * as TurnFixtures from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as McpTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as InstallGate from "../../provider/ProviderInstallationGate.ts";
import * as InstReg from "../../provider/ProviderInstanceRegistry.ts";
import * as Agy from "../Adapters/AntigravityAdapter.ts";
import * as ClaudeAdapter from "../Adapters/ClaudeAdapter.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "../Adapters/ClaudeQueryFake.ts";
import {
  CodexProviderCapabilities as CODEX_CAPS,
  codexViewedIdlePolicy,
} from "../Adapters/CodexAdapter.ts";
import * as CodexHist from "../Adapters/custom/codexNativeHistory.ts";
import * as CmdHub from "../CommandOutputHub.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as PS from "../ProjectionStore.ts";
import * as Reg from "../ProviderAdapterRegistry.ts";
import * as Ingestor from "../ProviderEventIngestor.ts";
import * as PSM from "../ProviderSessionManager.ts";
import * as Sw from "../ProviderSwitchService.ts";
import * as ThreadCmd from "../ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../ThreadDeletion.ts";
import * as Viewers from "../ThreadViewers.ts";
import * as Wire from "../WireProjection.ts";
import { hasForeignHandoffSource } from "./orchestrationHooks.ts";

const [tid, rid, mid, ptid, psid, pid, cid, drv] = [
  C.ThreadId.make,
  C.RunId.make,
  C.MessageId.make,
  C.ProviderThreadId.make,
  C.ProviderSessionId.make,
  C.ProviderInstanceId.make,
  C.CommandId.make,
  C.ProviderDriverKind.make,
];
const NOW = DateTime.makeUnsafe("2026-03-01T00:00:00.000Z");
const CODEX = drv("codex");
const CODEX_INST = pid("codex");
const CODEX_MODEL: C.ModelSelection = { instanceId: CODEX_INST, model: "gpt-5.4" };
const POLICY = PA.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(C.ClaudeSettings)({});
const nodeLayer = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const adapterTestLayer = Layer.merge(AdapterHarness.testLayer(), nodeLayer);

const stubAdapter = (
  id: string,
  driver: C.ProviderDriverKind,
  caps: C.OrchestrationV2ProviderCapabilities,
  type: "restart_session" | "apply_on_next_turn" = "restart_session",
): PA.ProviderAdapter["Service"] => ({
  instanceId: pid(id),
  driver,
  getCapabilities: () => Effect.succeed(caps),
  planSelectionTransition: () => Effect.succeed({ type }),
  openSession: () => Effect.die("unused"),
});

describe("Orchestration hooks custom", () => {
  it.effect(
    "rejects switching a non-empty or v1-imported thread onto Claude Code unless freshContext is requested",
    () => {
      const primary = pid("codex_primary");
      const caps = {
        ...CODEX_CAPS,
        sessions: { ...CODEX_CAPS.sessions, supportsModelSwitchInSession: false },
      };
      const layer = Sw.layer.pipe(
        Layer.provide(
          Reg.layerFromAdapters(
            [
              stubAdapter(primary, CODEX, caps),
              stubAdapter(
                "work-assistant",
                drv("claudeAgent"),
                ClaudeAdapter.ClaudeProviderCapabilities,
              ),
            ],
            {
              continuationKeys: { [primary]: "codex:primary", "work-assistant": "claude:work" },
            },
          ),
        ),
      );
      return Effect.gen(function* () {
        const svc = yield* Sw.ProviderSwitchServiceV2;
        const target = { instanceId: pid("work-assistant"), model: "test-model" };
        const tId = tid("thread_switch_service");
        const draft = PS.emptyProjection(
          PF.threadCreatedEvent(
            "ev:sw",
            PF.makeThread(tId, NOW, {
              modelSelection: { instanceId: primary, model: "gpt-5.1-codex" },
              worktreePath: "/repo",
            }),
          ),
        );
        const [ptId, sid] = [ptid("provider-thread:native"), psid("dead_session")];
        const history: C.OrchestrationV2ThreadProjection = {
          ...draft,
          thread: { ...draft.thread, activeProviderThreadId: ptId },
          providerSessions: [
            PF.makeProviderSession(sid, NOW, {
              providerInstanceId: primary,
              status: "stopped",
              cwd: "/repo",
              capabilities: caps,
              updatedAt: DateTime.add(NOW, { seconds: 1 }),
            }),
          ],
          providerThreads: [
            PF.makeProviderThread(tId, ptId, NOW, {
              providerInstanceId: primary,
              providerSessionId: sid,
              nativeThreadRef: { driver: CODEX, nativeId: "native-thread:abc", strength: "strong" },
            }),
          ],
        };
        const imported = {
          ...draft,
          thread: { ...draft.thread, historyOrigin: "v1_import" as const },
        };
        for (const projection of [history, imported]) {
          const err = yield* svc
            .plan({ projection, targetModelSelection: target })
            .pipe(Effect.flip);
          assert.include(String(err.cause), "Claude Code cannot receive conversation history");
        }
        for (const req of [{ projection: history, freshContext: true }, { projection: draft }])
          assert.equal(
            (yield* svc.plan({ ...req, targetModelSelection: target })).transition.type,
            "create_with_handoff",
          );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("retains T3 content and attachments until every bound native history is deleted", () =>
    Effect.gen(function* () {
      const tId = tid("thread:delete-plan");
      const command = {
        type: "thread.delete" as const,
        commandId: cid("command:delete-plan"),
        threadId: tId,
      };
      const proj = PS.emptyProjection(
        PF.threadCreatedEvent(
          "ev:dp",
          PF.makeThread(tId, NOW, { branch: "feature", worktreePath: "/workspace/feature" }),
        ),
      );
      const pt = PF.makeProviderThread(tId, ptid("pt:dp"), NOW, {
        nativeThreadRef: { nativeId: "native-parent", driver: CODEX, strength: "strong" },
      });
      const input = {
        command,
        projection: { ...proj, providerThreads: [pt, pt] },
        attachmentIds: ["photo"],
        now: DateTime.makeUnsafe("2026-09-04T00:00:00.000Z"),
        idAllocator: yield* IdAllocator.IdAllocatorV2,
      };
      const staged = yield* planThreadDeletion(input);
      assert.isFalse(staged.events.some((e) => e.type === "thread.deleted"));
      assert.equal(
        staged.events.reduce(PS.applyToProjection, input.projection).thread.nativeDeletionPending,
        command.commandId,
      );
      assert.deepEqual(
        staged.effects.map((e) => e.request.type).filter((t) => t !== "provider-session.detach"),
        ["provider-history.delete", "provider-history.finalize"],
      );
      const done = yield* planThreadDeletion({
        ...input,
        confirmed: new Set([`${CODEX_INST}\0native-parent`]),
      });
      assert.isTrue(done.events.some((e) => e.type === "thread.deleted"));
      assert.isTrue(done.effects.some((e) => e.request.type === "attachment.cleanup"));
    }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
  );

  it("identifies foreign history in an old handoff by the original message binding", () => {
    const [tId, srcId] = [tid("thread:handoff"), ptid("pt:source")];
    const srcPt = PF.makeProviderThread(tId, srcId, NOW, {
      nativeThreadRef: { driver: CODEX, strength: "strong", nativeId: "native:target" },
    });
    const handoff: C.OrchestrationV2ContextHandoff = {
      id: C.ContextHandoffId.make("h:1"),
      threadId: tId,
      targetRunId: rid("run:target"),
      fromProviderThreadIds: [],
      toProviderThreadId: ptid("pt:target"),
      coveredRunOrdinals: { from: 1, to: 2 },
      strategy: "full_thread_summary",
      status: "ready",
      summaryMessageId: null,
      summaryText: "",
      history: {
        messages: [
          {
            itemId: C.TurnItemId.make("i:1"),
            role: "user",
            text: "Preserve every line.",
            threadId: tId,
            runId: rid("run:source"),
            providerThreadId: srcId,
            status: "interrupted",
            kind: "user_message",
          },
        ],
        coverage: "Historical context; retrieve thread:handoff with t3_thread_read.",
        omittedItems: 0,
      },
      createdByProviderInstanceId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const proj = { contextTransfers: [], runs: [], providerThreads: [srcPt] };
    const claude = pid("custom-claude");
    assert.isTrue(hasForeignHandoffSource(proj, [handoff], claude));
    assert.isFalse(hasForeignHandoffSource(proj, [], claude));
    assert.isFalse(hasForeignHandoffSource(proj, [handoff], srcPt.providerInstanceId));
  });

  it("strips contextGuardian idleCompaction from wire payloads while preserving upstream values", () => {
    const [tId, mId] = [tid("thread-1"), mid("context-guardian:short_idle:t1:r1")];
    const item = {
      ...PF.makeDynamicToolItem(tId, C.TurnItemId.make("tool-1"), NOW),
      type: "user_message" as const,
      messageId: mId,
      inputIntent: "turn_start" as const,
      createdBy: "agent" as const,
      creationSource: "server" as const,
      text: "/compact",
      attachments: [],
      idleCompaction: "contextGuardian" as const,
    } as Extract<C.OrchestrationV2TurnItem, { readonly type: "user_message" }>;
    expect(Wire.projectTurnItemForWire(item)).not.toHaveProperty("idleCompaction");
    expect(Wire.projectTurnItemForDetail(item)).not.toHaveProperty("idleCompaction");
    expect(
      Wire.projectTurnItemForWire({ ...item, idleCompaction: "beforeCacheExpires" }),
    ).toMatchObject({ idleCompaction: "beforeCacheExpires" });
    const ev = PF.messageUpdatedEvent(
      "cg-msg",
      PF.makeMessage(tId, mId, NOW, {
        role: "user",
        text: "/compact",
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "contextGuardian",
      }),
    );
    expect(Wire.projectDomainEventForWire(ev).payload).not.toHaveProperty("idleCompaction");
  });
});

const voidFn = () => Effect.void;
const unimpl = (detail: string) => () =>
  Effect.fail(new PA.ProviderAdapterProtocolError({ driver: CODEX, detail }));
const BASE_RUNTIME = {
  instanceId: CODEX_INST,
  driver: CODEX,
  backgroundTasksEndWithProcess: true as const,
  ensureThread: unimpl("ensureThread"),
  resumeThread: (t: { providerThread: C.OrchestrationV2ProviderThread }) =>
    Effect.succeed(t.providerThread),
  startTurn: voidFn,
  resumeTurn: voidFn,
  compactThread: voidFn,
  steerTurn: voidFn,
  interruptTurn: voidFn,
  respondToRuntimeRequest: voidFn,
  readThreadSnapshot: unimpl("readThreadSnapshot"),
  rollbackThread: unimpl("rollbackThread"),
  forkThread: unimpl("forkThread"),
};

function makePsmLayer(i: {
  readonly idleTimeoutMs: number;
  readonly ended?: Queue.Queue<C.ProviderSessionId>;
  readonly getIdentity?: () => object | undefined;
  readonly changes?: PubSub.PubSub<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly upstream?: () => boolean;
}) {
  const stats = {
    openCount: 0,
    closeCount: 0,
    queues: new Map<string, Queue.Queue<PA.ProviderAdapterEvent, Cause.Done>>(),
  };
  const baseAdapter = PA.ProviderAdapter.of({
    ...stubAdapter(CODEX_INST, CODEX, CODEX_CAPS, "apply_on_next_turn"),
    viewedIdlePolicy: codexViewedIdlePolicy,
    requiresInstallationWhileRunning: true,
    openSession: (open) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<PA.ProviderAdapterEvent, Cause.Done>();
        const session = PF.makeProviderSession(open.providerSessionId, yield* DateTime.now, {
          cwd: POLICY.cwd ?? process.cwd(),
        });
        stats.openCount += 1;
        stats.queues.set(String(open.providerSessionId), events);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => (stats.closeCount += 1)).pipe(
            Effect.andThen(i.unloads ? Queue.offer(i.unloads, "close") : Effect.void),
          ),
        );
        return {
          ...BASE_RUNTIME,
          providerSessionId: open.providerSessionId,
          providerSession: session,
          events: Stream.fromQueue(events).pipe(
            Stream.ensuring(i.ended ? Queue.offer(i.ended, open.providerSessionId) : Effect.void),
          ),
          ...(i.upstream ? { hasActiveUpstreamConnection: Effect.sync(i.upstream) } : {}),
          unloadThread: ({ providerThread, archive }) =>
            i.unloads
              ? Queue.offer(
                  i.unloads,
                  `${archive ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                )
              : Effect.void,
        } satisfies PA.ProviderAdapterSessionRuntime;
      }),
  });
  const ids = new WeakMap<PA.ProviderAdapter["Service"], object>();
  const reg = !i.getIdentity
    ? Reg.layerSingle(baseAdapter)
    : Layer.succeed(
        Reg.ProviderAdapterRegistryV2,
        Reg.ProviderAdapterRegistryV2.of({
          get: (id) =>
            id === CODEX_INST
              ? Effect.sync(() => {
                  const w = { ...baseAdapter };
                  const cur = i.getIdentity!();
                  if (cur !== undefined) ids.set(w, cur);
                  return w;
                })
              : Effect.fail(new Reg.ProviderAdapterRegistryLookupError({ instanceId: id })),
          list: () => Effect.succeed([CODEX_INST]),
          instanceIdentity: (id) =>
            Effect.sync(() => (id === CODEX_INST ? i.getIdentity!() : undefined)),
          adapterInstanceIdentity: (r) => ids.get(r),
          subscribeChanges: PubSub.subscribe(i.changes!),
        }),
      );
  const base = Layer.mergeAll(
    PF.makePersistenceLayers().layerAll,
    McpTestkit.layer,
    McpProviderSessions.layer,
    ThreadCmd.layer,
    Viewers.layer,
    InstallGate.layer,
  );
  const layer = Layer.mergeAll(
    base,
    PSM.layerWithOptions({ idleTimeoutMs: i.idleTimeoutMs }).pipe(
      Layer.provide(
        Layer.mergeAll(
          base,
          reg.pipe(Layer.provide(McpProviderSessions.layer)),
          CmdHub.layer.pipe(Layer.provide(base)),
          Ingestor.layer.pipe(
            Layer.provide(Layer.mergeAll(base, InstReg.layerEmpty, TurnFixtures.layerRealGit)),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(nodeLayer));
  return { stats, layer };
}

const openPsmThread = (tidStr: string, evId: string, nativeId: string, deriveSid: boolean) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const mgr = yield* PSM.ProviderSessionManagerV2;
    const now = yield* DateTime.now;
    const tId = tid(tidStr);
    const sid = deriveSid
      ? ids.derive.providerSession({ providerInstanceId: CODEX_INST })
      : yield* ids.allocate.providerSession({ providerInstanceId: CODEX_INST, threadId: tId });
    const ptId = ids.derive.providerThread({ driver: CODEX, nativeThreadId: nativeId });
    yield* sink.write({
      events: [
        PF.threadCreatedEvent(evId, PF.makeThread(tId, now, { activeProviderThreadId: ptId })),
      ],
    });
    const req = {
      threadId: tId,
      providerSessionId: sid,
      modelSelection: CODEX_MODEL,
      runtimePolicy: POLICY,
    };
    return { tId, sid, ptId, now, req, runtime: yield* mgr.open(req), ids, mgr };
  });

describe("ProviderSessionManagerV2 & NativeHistoryDeletion", () => {
  it.effect(
    "ProviderSessionManagerV2 releases stale sessions when a provider instance is replaced and keeps them when identity is unchanged",
    () =>
      Effect.gen(function* () {
        let curId: object = { id: "instance-1" };
        const changes = yield* PubSub.unbounded<void>();
        const ended = yield* Queue.unbounded<C.ProviderSessionId>();
        const { stats, layer } = makePsmLayer({
          idleTimeoutMs: 60_000,
          ended,
          getIdentity: () => curId,
          changes,
        });
        yield* Effect.gen(function* () {
          const p = yield* openPsmThread("thread-psm-replace", "ev:psm:1", "native-thread", false);
          yield* PubSub.publish(changes, undefined);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.isTrue(Option.isSome(yield* p.mgr.get(p.sid)));
          assert.include(stats, { openCount: 1, closeCount: 0 });
          curId = { id: "instance-2" };
          yield* PubSub.publish(changes, undefined);
          assert.equal(yield* Queue.take(ended), p.sid);
          assert.isTrue(Option.isNone(yield* p.mgr.get(p.sid)));
          assert.equal(stats.closeCount, 1);
          assert.notStrictEqual(yield* p.mgr.open(p.req), p.runtime);
          assert.equal(stats.openCount, 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 keeps session and loaded thread alive while upstream connection is open, then closes once it drops",
    () =>
      Effect.gen(function* () {
        let alive = true;
        const unloads = yield* Queue.unbounded<string>();
        const { stats, layer } = makePsmLayer({
          idleTimeoutMs: 120_000,
          unloads,
          upstream: () => alive,
        });
        yield* Effect.gen(function* () {
          const store = yield* PS.ProjectionStoreV2;
          const p = yield* openPsmThread(
            "thread-upstream-ws",
            "ev:psm:2",
            "native-upstream-ws",
            true,
          );
          const runId = p.ids.derive.run({ threadId: p.tId, ordinal: 1 });
          const pt = PF.makeProviderThread(p.tId, p.ptId, p.now, {
            providerSessionId: p.sid,
            nativeThreadRef: { driver: CODEX, nativeId: "native-upstream-ws", strength: "strong" },
          });
          yield* p.runtime.startTurn({
            appThread: (yield* store.getThreadProjection(p.tId)).thread,
            threadId: p.tId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: p.ids.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: p.ids.derive.rootNode({ runId }),
            providerThread: pt,
            message: AdapterHarness.turnMessage("hello", {
              messageId: yield* p.ids.allocate.message({ threadId: p.tId, ordinal: 1 }),
              creationSource: "server",
            }),
            modelSelection: CODEX_MODEL,
            runtimePolicy: POLICY,
          });
          const sub = yield* p.runtime.subscribeEvents!();
          yield* Queue.offer(stats.queues.get(String(p.sid))!, {
            type: "turn.terminal",
            driver: CODEX,
            providerThreadId: pt.id,
            providerTurnId: p.ids.derive.providerTurn({
              driver: CODEX,
              nativeTurnId: "native-turn-upstream-1",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* sub.events.pipe(Stream.runHead);
          yield* TestClock.adjust("5 minutes");
          assert.isTrue(Option.isNone(yield* Queue.poll(unloads)));
          assert.equal(stats.closeCount, 0);
          alive = false;
          yield* TestClock.adjust("30 seconds");
          assert.equal(stats.closeCount, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "preserves the thread on unverified native deletion and purges after a verified retry",
    () => {
      const [agyInst, agyDriver] = [pid("antigravity_test"), drv("antigravity")];
      const del = vi.fn((_input: { cwd: string; nativeId: string }) => Effect.void);
      const adapter = stubAdapter(
        agyInst,
        agyDriver,
        { ...CODEX_CAPS, turns: { ...CODEX_CAPS.turns, supportsNativeGoals: true } },
        "apply_on_next_turn",
      );
      const inst = {
        instanceId: agyInst,
        driverKind: agyDriver,
        continuationIdentity: { driverKind: agyDriver, continuationKey: "antigravity:test" },
        displayName: "Antigravity test",
        enabled: true,
        deleteNativeHistory: del,
        snapshot: { getSnapshot: Effect.succeed({}) },
        orchestrationAdapter: adapter,
        textGeneration: {},
      } as unknown as ProviderInstance;
      const db = Sqlite.layerMemory;
      const layer = Layer.merge(
        ProjectStore.layer.pipe(Layer.provide(db)),
        Replay.layerWithRegistry({ name: "native-deletion-custom" }, Reg.layerSingle(adapter), {
          databaseLayer: db,
          runEffectWorker: false,
          providerInstances: {
            getInstance: (id) => Effect.succeed(id === agyInst ? inst : undefined),
            listInstances: Effect.succeed([inst]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          },
        }),
      );
      return Effect.gen(function* () {
        const orch = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projects = yield* ProjectStore.ProjectStoreV2;
        const at = yield* DateTime.now;
        const iso = DateTime.formatIso(at);
        const [projectId, threadId, cwd, nativeId] = [
          C.ProjectId.make("nd-p"),
          tid("nd-t"),
          "/workspace/nd",
          "nd-sess",
        ];
        yield* projects.apply({
          sequence: 1,
          eventId: C.EventId.make("nd-p"),
          aggregateKind: "project",
          aggregateId: projectId,
          type: "project.created",
          occurredAt: iso,
          commandId: cid("nd-pc"),
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "History",
            workspaceRoot: cwd,
            defaultModelSelection: null,
            scripts: [],
            createdAt: iso,
            updatedAt: iso,
          },
        });
        yield* orch.dispatch({
          type: "thread.create",
          threadId,
          projectId,
          commandId: cid("nd-c"),
          title: "History survives",
          modelSelection: { instanceId: agyInst, model: "test" },
          createdBy: "user",
          creationSource: "web",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        for (const strength of ["weak", "strong"] as const) {
          yield* sink.write({
            events: [
              PF.providerThreadUpdatedEvent(
                `nd-b:${strength}`,
                PF.makeProviderThread(threadId, ptid("nd-b"), at, {
                  driver: agyDriver,
                  providerInstanceId: agyInst,
                  nativeThreadRef: { driver: agyDriver, nativeId, strength },
                }),
              ),
            ],
          });
          yield* orch.dispatch({
            type: "thread.delete",
            threadId,
            commandId: cid(`nd:${strength}`),
          });
          yield* worker.drain();
          if (strength === "weak") {
            for (const d of [100, 200, 400, 800]) {
              yield* TestClock.adjust(d);
              yield* worker.drain();
            }
          }
          const view = yield* orch.getThreadProjection(threadId);
          if (strength === "weak") {
            assert.isNull(view.thread.deletedAt);
            assert.isUndefined(view.thread.nativeDeletionPending);
            assert.isTrue(
              view.turnItems.some((i) => i.type === "system_notice" && i.status === "failed"),
            );
            assert.isFalse(del.mock.calls.some(([c]) => c.nativeId === nativeId));
          } else {
            assert.isNotNull(view.thread.deletedAt);
            assert.deepEqual(
              del.mock.calls.filter(([c]) => c.nativeId === nativeId),
              [[{ nativeId, cwd }]],
            );
          }
        }
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("Adapters custom", () => {
  it("pins Claude's tool search on unless explicitly disabled", () => {
    for (const v of [undefined, "auto", "auto:10", "auto:99.5", "auto:x", "auto:Infinity"])
      assert.equal(ClaudeAdapter.claudeToolSearchOverride(v), "true", String(v));
    for (const v of ["true", "false", "auto:0", "auto:100", "auto:-5", "auto:150"])
      assert.isUndefined(ClaudeAdapter.claudeToolSearchOverride(v), v);
  });

  it.effect(
    "measures streamed output speed after first content, excluding prompt and tool time",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const fake = yield* makeFakeClaudeQueryRunner({
          sessionId: "11111111-1111-4111-8111-111111111111",
          manual: true,
        });
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" }),
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: fake.runner,
          resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
        });
        const harness = yield* AdapterHarness.open(adapter, {
          modelSelection: {
            instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
            model: "claude-sonnet-4-6",
            options: [{ id: "effort", value: "ultrathink" }],
          },
          cwd: "/workspace",
          promptSuggestions: Effect.succeed(false),
          backgroundCompaction: Effect.succeed(false),
        });
        yield* (yield* harness.ensureThread()).startTurn("Continue.");
        const zero = {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        };
        const emit = (ev: Parameters<typeof F.streamDelta>[0]) =>
          fake.controller.emit(F.streamDelta(ev));
        const delta = {
          type: "content_block_delta" as const,
          index: 0,
          delta: { type: "text_delta" as const, text: "Hello" },
        };
        yield* emit({ type: "message_start", message: { id: "msg_speed", usage: zero } });
        yield* emit({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        for (const d of ["10 seconds", "2 seconds"] as const) {
          yield* TestClock.adjust(d);
          yield* emit(delta);
        }
        yield* emit({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { ...zero, input_tokens: 10, output_tokens: 384 },
        });
        yield* fake.controller.emit(F.result({ result: "Done." }));
        yield* harness.awaitMatchingEvent(() => harness.terminals().length >= 1, "terminal #1");
        assert.deepEqual(
          harness
            .eventsOf("provider_turn.updated")
            .flatMap((e) =>
              e.providerTurn.tokenUsage?.outputTokensPerSecond != null
                ? [e.providerTurn.tokenUsage.outputTokensPerSecond]
                : [],
            ),
          [192],
        );
      }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.effect("disables thread rollback capability and resolves profile history files", () =>
    Effect.gen(function* () {
      const base = {
        instanceId: pid("antigravity-custom-test"),
        selfInvocation: yield* resolveSelfInvocation(),
        withProcess: <A, E, R>(_stop: Effect.Effect<void>, task: Effect.Effect<A, E, R>) => task,
        defaultModel: Effect.undefined,
        makeRuntime: () => makeFakeAcpRuntime().pipe(Effect.map((f) => f.runtime)),
      };
      assert.isFalse(
        (yield* (yield* Agy.makeAntigravityAdapter(base)).getCapabilities()).threads
          .canRollbackThread,
      );
      const flavor = Agy.makeAntigravityAcpAdapterFlavor({
        ...base,
        profileDirectory: "/profiles/agy",
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        fileSystem: yield* FileSystem.FileSystem,
        host: yield* ProviderHost.ProviderHost,
      });
      assert.isFalse(flavor.capabilities.threads.canRollbackThread);
      assert.isUndefined(flavor.historyFilesFor?.("not-a-uuid"));
      const files = flavor.historyFilesFor?.("11111111-1111-4111-8111-111111111111");
      assert.isDefined(files);
      assert.isTrue(files!.transcript.endsWith("11111111-1111-4111-8111-111111111111.db"));
      assert.equal(files!.companions?.length, 6);
    }).pipe(Effect.provide(adapterTestLayer)),
  );

  const ep = (host: string, port: number) => ({ host, port });

  it("parses established Windows netstat remotes for the target PID only", () => {
    const sample = `Active Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    127.0.0.1:54321        127.0.0.1:3773         ESTABLISHED     4242\r\n  TCP    198.18.0.1:54322       198.18.0.55:443        ESTABLISHED     4242\r\n  TCP    198.18.0.1:54323       104.18.32.47:443       CLOSE_WAIT      4242\r\n  TCP    [::1]:54324            [2606:4700::1]:443     ESTABLISHED     4242\r\n  TCP    198.18.0.1:54325       1.1.1.1:443            ESTABLISHED     9999`;
    expect(CodexHist.parseNetstatEstablishedRemotes(sample, 4242)).toEqual([
      ep("127.0.0.1", 3773),
      ep("198.18.0.55", 443),
      ep("2606:4700::1", 443),
    ]);
  });

  it("parses established lsof remotes on macOS/Linux", () => {
    const sample = `COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME\ncodex   12345  yhy   19u  IPv4 0x1234567890abcdef      0t0  TCP 127.0.0.1:51234->127.0.0.1:3773 (ESTABLISHED)\ncodex   12345  yhy   20u  IPv4 0x1234567890abcde0      0t0  TCP 198.18.0.1:51235->198.18.0.88:443 (ESTABLISHED)\ncodex   12345  yhy   21u  IPv6 0x1234567890abcde1      0t0  TCP [::1]:51236->[2606:4700::6812:202f]:443 (ESTABLISHED)`;
    expect(CodexHist.parseLsofEstablishedRemotes(sample)).toEqual([
      ep("127.0.0.1", 3773),
      ep("198.18.0.88", 443),
      ep("2606:4700::6812:202f", 443),
    ]);
  });

  it("distinguishes upstream endpoints from local MCP sockets and honors local proxy ports", () => {
    const proxyPorts = CodexHist.extractProxyPorts({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://localhost:7891",
      ALL_PROXY: "socks5://10.0.0.2:1080",
    });
    expect([...proxyPorts]).toEqual([7890, 7891]);
    for (const [remote, filter, expected] of [
      [ep("198.18.0.55", 443), { proxyPorts }, true],
      [ep("2606:4700::1", 443), { proxyPorts }, true],
      [ep("127.0.0.1", 3773), { proxyPorts }, false],
      [ep("127.0.0.1", 7890), { proxyPorts }, true],
      [ep("127.0.0.1", 7890), { proxyPorts, ignoredLoopbackPorts: new Set([7890]) }, false],
    ] as const)
      expect(CodexHist.isUpstreamRemote(remote, filter)).toBe(expected);
  });
});
