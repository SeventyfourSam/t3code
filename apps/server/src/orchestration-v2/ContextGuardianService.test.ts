// @effect-diagnostics nodeBuiltinImport:off -- Uses temporary JSONL fixture on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import { DEFAULT_CONTEXT_POLICY } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { inspectActiveThreadImages, scanClaudeSessionImages } from "./ActiveImageTracker.ts";
import * as ContextGuardianService from "./ContextGuardianService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const NOW_MS = Date.parse("2026-12-03T12:00:00.000Z");
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);

function makeProjection(input: {
  readonly driver: "claudeAgent" | "antigravity";
  readonly usedTokens: number;
  readonly imageAttachments?: number;
  readonly userText?: string;
}): OrchestrationV2ThreadProjection {
  const threadId = ThreadId.make("thread-cg");
  const runId = RunId.make("run-cg-1");
  const msgId = MessageId.make("msg-cg-1");
  const nodeId = NodeId.make("node-cg-1");
  const ptId = ProviderThreadId.make(`pt-${input.driver}`);
  const instanceId = ProviderInstanceId.make(input.driver);
  const driver = ProviderDriverKind.make(input.driver);
  const attachments = Array.from({ length: input.imageAttachments ?? 0 }, (_, idx) => ({
    type: "image" as const,
    id: `att-${idx}`,
    name: `img-${idx}.png`,
    mimeType: "image/png",
    sizeBytes: 250_000,
  }));

  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("proj-1"),
      title: "Test",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId, model: "test-model" },
      providerInstanceId: instanceId,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      activeProviderThreadId: ptId,
      createdAt: at(-60_000),
      updatedAt: at(),
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      settledOverride: null,
      lastVisitedAt: at(),
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        userMessageId: msgId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        providerInstanceId: instanceId,
        providerThreadId: ptId,
        modelSelection: { instanceId, model: "test-model" },
        status: "completed",
        requestedAt: at(-10_000),
        startedAt: at(-9_000),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: msgId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: input.userText ?? "check these screenshots",
        attachments,
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-10_000),
        updatedAt: at(-10_000),
      },
    ],
    providerThreads: [
      {
        id: ptId,
        ownerNodeId: nodeId,
        appThreadId: threadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        contextUsage: { usedTokens: input.usedTokens },
        createdAt: at(-60_000),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn-1"),
        providerThreadId: ptId,
        nodeId,
        runAttemptId: RunAttemptId.make("attempt-1"),
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-9_000),
        completedAt: at(),
        tokenUsage: {
          usedTokens: input.usedTokens,
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    plans: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    visibleTurnItems: [],
    updatedAt: at(),
  };
}

describe("ActiveImageTracker", () => {
  it("tracks active images incrementally and resets on compact_boundary", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-img-scan-"));
    try {
      const filePath = NodePath.join(dir, "sess-1.jsonl");
      const imgPayload = "A".repeat(400);
      NodeFS.writeFileSync(
        filePath,
        [
          JSON.stringify({
            type: "user",
            timestamp: "2026-12-03T10:00:00Z",
            message: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: imgPayload },
                },
              ],
            },
          }),
          JSON.stringify({ type: "system", subtype: "compact_boundary" }),
          JSON.stringify({
            type: "user",
            timestamp: "2026-12-03T11:00:00Z",
            message: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/webp", data: imgPayload },
                },
              ],
            },
          }),
        ].join("\n") + "\n",
      );

      const first = scanClaudeSessionImages("sess-1", filePath);
      expect(first?.count).toBe(1);
      expect(first?.bytes).toBe(300);

      // Incremental append adds a second image
      NodeFS.appendFileSync(
        filePath,
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-03T11:05:00Z",
          message: {
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/jpeg", data: "B".repeat(800) },
              },
            ],
          },
        }) + "\n",
      );
      const second = scanClaudeSessionImages("sess-1", filePath);
      expect(second?.count).toBe(2);
      expect(second?.bytes).toBe(900);

      // Compact resets to 0
      NodeFS.appendFileSync(
        filePath,
        JSON.stringify({ type: "system", subtype: "compact_boundary" }) + "\n",
      );
      const third = scanClaudeSessionImages("sess-1", filePath);
      expect(third?.count).toBe(0);
      expect(third?.bytes).toBe(0);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes pre-compaction and pre-rollover images on a fresh providerThread", () => {
    const oldProviderThreadId = ProviderThreadId.make(
      "provider-thread:provider:claudeAgent:native-thread:pending%3Arun%3Athread%3At1%3Aordinal%3A1",
    );
    const newProviderThreadId = ProviderThreadId.make(
      "provider-thread:provider:claudeAgent:native-thread:pending%3Arun%3Athread%3At1%3Aordinal%3A10",
    );
    const oldRunId = RunId.make("run-old");
    const newRunId = RunId.make("run-new");

    const oldImageMsg = {
      id: MessageId.make("m-old"),
      threadId: ThreadId.make("t-1"),
      runId: oldRunId,
      nodeId: null,
      role: "user" as const,
      text: "earlier image",
      attachments: [
        {
          type: "image" as const,
          id: "att-1",
          name: "old.png",
          mimeType: "image/png",
          sizeBytes: 1_500_000,
        },
      ],
      streaming: false,
      createdAt: DateTime.makeUnsafe(NOW_MS - 120 * 60_000),
      updatedAt: DateTime.makeUnsafe(NOW_MS - 120 * 60_000),
      createdBy: "user" as const,
      creationSource: "web" as const,
    };

    const newImageMsg = {
      ...oldImageMsg,
      id: MessageId.make("m-new"),
      runId: newRunId,
      text: "fresh image",
      attachments: [
        {
          type: "image" as const,
          id: "att-2",
          name: "new.png",
          mimeType: "image/png",
          sizeBytes: 250_000,
        },
      ],
      createdAt: DateTime.makeUnsafe(NOW_MS - 5 * 60_000),
      updatedAt: DateTime.makeUnsafe(NOW_MS - 5 * 60_000),
    };

    const compactionOnOldCore = {
      id: "turn-item-compact",
      type: "compaction" as const,
      status: "completed" as const,
      providerThreadId: oldProviderThreadId,
      completedAt: DateTime.makeUnsafe(NOW_MS - 30 * 60_000),
      updatedAt: DateTime.makeUnsafe(NOW_MS - 30 * 60_000),
    } as unknown as OrchestrationV2ThreadProjection["turnItems"][number];

    // After rollover following compaction on the old providerThread, old images are excluded.
    const afterCompactionRollover = inspectActiveThreadImages({
      providerThread: {
        id: newProviderThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
      },
      messages: [oldImageMsg],
      turnItems: [compactionOnOldCore],
      runs: [{ id: oldRunId, providerThreadId: oldProviderThreadId }],
    });
    expect(afterCompactionRollover.count).toBe(0);
    expect(afterCompactionRollover.bytes).toBe(0);

    // Without a compaction item (e.g. provider-switch handoff), runs filter excludes old core images
    // while keeping images belonging to the current providerThread.
    const afterHandoff = inspectActiveThreadImages({
      providerThread: {
        id: newProviderThreadId,
        driver: ProviderDriverKind.make("antigravity"),
      },
      messages: [oldImageMsg, newImageMsg],
      turnItems: [],
      runs: [
        { id: oldRunId, providerThreadId: oldProviderThreadId },
        { id: newRunId, providerThreadId: newProviderThreadId },
      ],
    });
    expect(afterHandoff.count).toBe(1);
    expect(afterHandoff.bytes).toBe(250_000);
  });
});

describe("ContextGuardianService", () => {
  it.effect("auto-compacts antigravity threads at unified 300K hard ceiling", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const data = makeProjection({ driver: "antigravity", usedTokens: 305_000 });
      const dispatched: Array<{ text: string; idleCompaction?: string | undefined }> = [];
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "ContextGuardianService.guardThreadAfterRun")
              Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });

      const deps = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.make({
            id: EventId.make("ev-1"),
            type: "run.updated",
            threadId: data.thread.id,
            runId: data.runs[0]!.id,
            occurredAt: at(),
            payload: data.runs[0]!,
          }),
          dispatch: (cmd) =>
            Effect.sync(() => {
              if (cmd.type === "message.dispatch") {
                dispatched.push({ text: cmd.text, idleCompaction: cmd.idleCompaction });
              }
              return { sequence: 1, storedEvents: [] };
            }),
          updateProviderThreadContextTelemetry: () => Effect.void,
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () => Effect.succeed(data),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [data.thread.providerInstanceId]: {
                driver: data.providerThreads[0]!.driver,
                enabled: true,
              },
            },
          }),
        }),
        Layer.mock(ServerConfig.ServerConfig)({
          stateDir: NodeOS.tmpdir(),
        } as never),
      );

      yield* Effect.gen(function* () {
        const svc = yield* ContextGuardianService.make({
          readPolicy: () => DEFAULT_CONTEXT_POLICY,
        });
        yield* svc.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(deps), Effect.withTracer(tracer));

      expect(dispatched).toEqual([{ text: "/compact", idleCompaction: undefined }]);
    }),
  );

  it.effect(
    "immediately evaluates super-heavy images without idle wait and auto-compacts when obsolete",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const data = makeProjection({
          driver: "antigravity",
          usedTokens: 120_000,
          imageAttachments: 26,
        });
        const dispatched: Array<{ text: string; idleCompaction?: string | undefined }> = [];
        let evalCalls = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ContextGuardianService.guardThreadAfterRun")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });

        const deps = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("ev-2"),
              type: "run.updated",
              threadId: data.thread.id,
              runId: data.runs[0]!.id,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: (cmd) =>
              Effect.sync(() => {
                if (cmd.type === "message.dispatch") {
                  dispatched.push({ text: cmd.text, idleCompaction: cmd.idleCompaction });
                }
                return { sequence: 1, storedEvents: [] };
              }),
            updateProviderThreadContextTelemetry: () => Effect.void,
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: () => Effect.succeed(data),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [data.thread.providerInstanceId]: {
                  driver: data.providerThreads[0]!.driver,
                  enabled: true,
                },
              },
            }),
          }),
          Layer.mock(ServerConfig.ServerConfig)({
            stateDir: NodeOS.tmpdir(),
          } as never),
        );

        yield* Effect.gen(function* () {
          const svc = yield* ContextGuardianService.make({
            readPolicy: () => DEFAULT_CONTEXT_POLICY,
            evaluate: async () => {
              evalCalls += 1;
              return {
                stageCompleted: true,
                imagesObsolete: true,
                decision: "auto_compact",
                confidence: 0.92,
                reason: "历史调试截图均属上一阶段",
                model: "deepseek-v4.1-flash-1017",
              };
            },
          });
          yield* svc.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(deps), Effect.withTracer(tracer));

        expect(evalCalls).toBe(1);
        expect(dispatched).toEqual([{ text: "/compact", idleCompaction: undefined }]);
      }),
  );
});
