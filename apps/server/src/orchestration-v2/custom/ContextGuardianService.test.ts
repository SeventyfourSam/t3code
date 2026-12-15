// oxlint-disable effecttsgo/node-builtin-import -- Uses temporary JSONL fixture on disk.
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

import { DEFAULT_CONTEXT_POLICY } from "../../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { inspectActiveThreadImages, scanClaudeSessionImages } from "../ActiveImageTracker.ts";
import * as ContextGuardianService from "../ContextGuardianService.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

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
        tokenUsage: { usedTokens: input.usedTokens, updatedAt: DateTime.formatIso(at()) },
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

const runGuardianCase = (input: {
  readonly eventId: string;
  readonly data: OrchestrationV2ThreadProjection;
  readonly evaluate?: NonNullable<Parameters<typeof ContextGuardianService.make>[0]>["evaluate"];
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const dispatched: Array<{ text: string; idleCompaction?: string | undefined }> = [];
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ContextGuardianService.guardThreadAfterRun") {
            Deferred.doneUnsafe(done, Effect.void);
          }
        };
        return span;
      },
    });
    const deps = Layer.mergeAll(
      Layer.succeed(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.make({
          id: EventId.make(input.eventId),
          type: "run.updated",
          threadId: input.data.thread.id,
          runId: input.data.runs[0]!.id,
          occurredAt: at(),
          payload: input.data.runs[0]!,
        }),
        dispatch: (cmd: Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0]) =>
          Effect.sync(() => {
            if (cmd.type === "message.dispatch") {
              dispatched.push({ text: cmd.text, idleCompaction: cmd.idleCompaction });
            }
            return { sequence: 1, storedEvents: [] };
          }),
        updateProviderThreadContextTelemetry: () => Effect.void,
      } as unknown as Orchestrator.OrchestratorV2Shape),
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getThreadRecords: () => Effect.succeed(input.data),
      } as unknown as ProjectionStore.ProjectionStoreV2Shape),
      Layer.succeed(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [input.data.thread.providerInstanceId]: {
              driver: input.data.providerThreads[0]!.driver,
              enabled: true,
            },
          },
        }),
      } as unknown as ServerSettings.ServerSettingsService["Service"]),
      Layer.succeed(ServerConfig.ServerConfig, {
        stateDir: NodeOS.tmpdir(),
      } as unknown as ServerConfig.ServerConfig["Service"]),
    );
    yield* Effect.gen(function* () {
      const svc = yield* ContextGuardianService.make({
        readPolicy: () => DEFAULT_CONTEXT_POLICY,
        ...(input.evaluate ? { evaluate: input.evaluate } : {}),
      });
      yield* svc.start();
      yield* Deferred.await(done);
    }).pipe(Effect.provide(deps), Effect.withTracer(tracer));
    return dispatched;
  });

describe("ActiveImageTracker", () => {
  it("tracks active images incrementally and resets on compact_boundary", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-img-scan-"));
    try {
      const filePath = NodePath.join(dir, "sess-1.jsonl");
      const imgLine = (timestamp: string, media_type: string, data: string) =>
        JSON.stringify({
          type: "user",
          timestamp,
          message: { content: [{ type: "image", source: { type: "base64", media_type, data } }] },
        });
      const compactLine = JSON.stringify({ type: "system", subtype: "compact_boundary" });

      NodeFS.writeFileSync(
        filePath,
        [
          imgLine("2026-12-03T10:00:00Z", "image/png", "A".repeat(400)),
          compactLine,
          imgLine("2026-12-03T11:00:00Z", "image/webp", "A".repeat(400)),
        ].join("\n") + "\n",
      );
      expect(scanClaudeSessionImages("sess-1", filePath)).toMatchObject({ count: 1, bytes: 300 });

      NodeFS.appendFileSync(
        filePath,
        imgLine("2026-12-03T11:05:00Z", "image/jpeg", "B".repeat(800)) + "\n",
      );
      expect(scanClaudeSessionImages("sess-1", filePath)).toMatchObject({ count: 2, bytes: 900 });

      NodeFS.appendFileSync(filePath, compactLine + "\n");
      expect(scanClaudeSessionImages("sess-1", filePath)).toMatchObject({ count: 0, bytes: 0 });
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
    const makeImageMsg = (id: string, runId: RunId, sizeBytes: number, offsetMin: number) => ({
      id: MessageId.make(id),
      threadId: ThreadId.make("t-1"),
      runId,
      nodeId: null,
      role: "user" as const,
      text: id,
      attachments: [
        {
          type: "image" as const,
          id: `att-${id}`,
          name: `${id}.png`,
          mimeType: "image/png",
          sizeBytes,
        },
      ],
      streaming: false,
      createdAt: at(-offsetMin * 60_000),
      updatedAt: at(-offsetMin * 60_000),
      createdBy: "user" as const,
      creationSource: "web" as const,
    });
    const oldImageMsg = makeImageMsg("m-old", oldRunId, 1_500_000, 120);
    const newImageMsg = makeImageMsg("m-new", newRunId, 250_000, 5);
    const compactionOnOldCore = {
      id: "turn-item-compact",
      type: "compaction" as const,
      status: "completed" as const,
      providerThreadId: oldProviderThreadId,
      completedAt: at(-30 * 60_000),
      updatedAt: at(-30 * 60_000),
    } as unknown as OrchestrationV2ThreadProjection["turnItems"][number];

    expect(
      inspectActiveThreadImages({
        providerThread: { id: newProviderThreadId, driver: ProviderDriverKind.make("claudeAgent") },
        messages: [oldImageMsg],
        turnItems: [compactionOnOldCore],
        runs: [{ id: oldRunId, providerThreadId: oldProviderThreadId }],
      }),
    ).toMatchObject({ count: 0, bytes: 0 });

    expect(
      inspectActiveThreadImages({
        providerThread: { id: newProviderThreadId, driver: ProviderDriverKind.make("antigravity") },
        messages: [oldImageMsg, newImageMsg],
        turnItems: [],
        runs: [
          { id: oldRunId, providerThreadId: oldProviderThreadId },
          { id: newRunId, providerThreadId: newProviderThreadId },
        ],
      }),
    ).toMatchObject({ count: 1, bytes: 250_000 });
  });
});

describe("ContextGuardianService", () => {
  it.effect("auto-compacts antigravity threads at unified 300K hard ceiling", () =>
    Effect.gen(function* () {
      const dispatched = yield* runGuardianCase({
        eventId: "ev-1",
        data: makeProjection({ driver: "antigravity", usedTokens: 305_000 }),
      });
      expect(dispatched).toEqual([{ text: "/compact", idleCompaction: undefined }]);
    }),
  );

  it.effect(
    "immediately evaluates super-heavy images without idle wait and auto-compacts when obsolete",
    () =>
      Effect.gen(function* () {
        let evalCalls = 0;
        const dispatched = yield* runGuardianCase({
          eventId: "ev-2",
          data: makeProjection({
            driver: "antigravity",
            usedTokens: 120_000,
            imageAttachments: 26,
          }),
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
        expect(evalCalls).toBe(1);
        expect(dispatched).toEqual([{ text: "/compact", idleCompaction: undefined }]);
      }),
  );
});
