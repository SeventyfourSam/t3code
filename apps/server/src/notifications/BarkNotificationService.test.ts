import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type Project,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { DEFAULT_CONTEXT_POLICY, type ContextPolicyConfig } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  buildBarkFallbackSummary,
  buildBarkNotificationTitle,
  make as makeBarkNotificationService,
  normalizeBarkSummary,
  parseBarkTarget,
  type BarkSummaryContext,
} from "./BarkNotificationService.ts";

const NOW = DateTime.makeUnsafe("2026-12-05T08:00:00.000Z");

function barkPolicy(
  overrides?: Partial<ContextPolicyConfig["notifications"]["bark"]>,
): ContextPolicyConfig {
  return {
    ...DEFAULT_CONTEXT_POLICY,
    notifications: {
      bark: {
        ...DEFAULT_CONTEXT_POLICY.notifications.bark,
        enabled: true,
        url: "https://api.day.app/testDeviceKey123/",
        group: "T3 Code",
        ...overrides,
      },
    },
  };
}

function makeThreadProjection(overrides?: {
  readonly isSubagent?: boolean;
  readonly runStatus?: "completed" | "failed" | "running";
  readonly userText?: string;
  readonly assistantText?: string;
  readonly rolloverKind?: "summary_request" | "anchor";
  readonly requestKind?: "command" | "user_input";
  readonly requestStatus?: "pending" | "resolved";
}): Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "runtimeRequests" | "turnItems"
> {
  const threadId = ThreadId.make("thread-1");
  const projectId = ProjectId.make("project-1");
  const runId = RunId.make("run-1");
  const userMsgId = MessageId.make("msg-user-1");
  const assistantMsgId = MessageId.make("msg-assistant-1");
  const requestId = RuntimeRequestId.make("req-1");
  const nodeId = NodeId.make("node-1");

  return {
    thread: {
      id: threadId,
      projectId,
      title: "修复 MCP 延迟加载",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      modelSelection: { provider: "antigravity", model: "gemini-4-neon" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: overrides?.isSubagent
        ? {
            parentThreadId: ThreadId.make("thread-root"),
            rootThreadId: ThreadId.make("thread-root"),
            relationshipToParent: "subagent",
            depth: 1,
          }
        : {
            parentThreadId: null,
            rootThreadId: threadId,
            relationshipToParent: null,
            depth: 0,
          },
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      settledOverride: null,
      autoSettleOnMerge: null,
      snoozedAt: null,
      snoozedUntil: null,
      pinned: false,
      pinOrder: null,
      activeOrder: null,
      tags: [],
      lastVisitedAt: null,
      markedUnreadAt: null,
    } as unknown as OrchestrationV2ThreadProjection["thread"],
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        providerThreadId: null,
        userMessageId: userMsgId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: overrides?.runStatus ?? "completed",
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: NOW,
        checkpointId: null,
        contextHandoffId: null,
        ...(overrides?.rolloverKind ? { rolloverKind: overrides.rolloverKind } : {}),
      } as unknown as OrchestrationV2ThreadProjection["runs"][number],
    ],
    messages: [
      {
        id: userMsgId,
        threadId,
        runId,
        role: "user",
        text: overrides?.userText ?? "帮我排查为什么压缩后还有 47K",
        attachments: [],
        createdAt: NOW,
        updatedAt: NOW,
      } as unknown as OrchestrationV2ThreadProjection["messages"][number],
      {
        id: assistantMsgId,
        threadId,
        runId,
        role: "assistant",
        text:
          overrides?.assistantText ?? "已修复 stdio 桥接未转发 deferred 头的问题，测试全部通过。",
        attachments: [],
        createdAt: NOW,
        updatedAt: NOW,
      } as unknown as OrchestrationV2ThreadProjection["messages"][number],
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: overrides?.requestKind ?? "command",
        status: overrides?.requestStatus ?? "pending",
        responseCapability: { type: "message" },
        createdAt: NOW,
        resolvedAt: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item-approval"),
        threadId,
        runId,
        nodeId,
        type: "approval_request",
        status: "waiting",
        requestId,
        requestKind: "command",
        prompt: "Run npm test",
        reason: "Verify fixes",
        createdAt: NOW,
        updatedAt: NOW,
      } as unknown as OrchestrationV2ThreadProjection["turnItems"][number],
      {
        id: TurnItemId.make("item-error"),
        threadId,
        runId,
        nodeId,
        type: "error",
        status: "failed",
        failure: {
          code: "provider_error",
          title: "Provider failed",
          message: "API rate limit exceeded",
          retryable: false,
        },
        createdAt: NOW,
        updatedAt: NOW,
      } as unknown as OrchestrationV2ThreadProjection["turnItems"][number],
    ],
  };
}

describe("BarkNotificationService helpers", () => {
  it("parses Bark URLs into push endpoint and device key", () => {
    expect(parseBarkTarget("https://api.day.app/abcDEF123/")).toEqual({
      endpoint: "https://api.day.app/push",
      deviceKey: "abcDEF123",
    });
    expect(parseBarkTarget("https://bark.example.com/sub/my%20key")).toEqual({
      endpoint: "https://bark.example.com/sub/push",
      deviceKey: "my key",
    });
    expect(parseBarkTarget("")).toBeNull();
    expect(parseBarkTarget("https://user:pass@api.day.app/key")).toBeNull();
    expect(parseBarkTarget("https://api.day.app/")).toBeNull();
  });

  it("normalizes and clamps summaries strictly to maxChars", () => {
    expect(normalizeBarkSummary("摘要：“已修复 MCP 桥接并跑通所有单测！”\n补充说明", 20)).toBe(
      "已修复 MCP 桥接并跑通所有单测",
    );
    expect(
      Array.from(normalizeBarkSummary("这是一段非常长非常长超过二十个字的状态描述文本", 20)).length,
    ).toBe(20);
  });

  it("formats notification titles and fallbacks cleanly", () => {
    expect(
      buildBarkNotificationTitle({
        kind: "completed",
        projectTitle: "t3code",
        threadTitle: "修复 MCP 延迟加载",
        isSubagent: false,
      }),
    ).toBe("[完成] t3code · 修复 MCP 延迟加载");

    expect(
      buildBarkNotificationTitle({
        kind: "approval",
        projectTitle: "t3code",
        threadTitle: "子任务",
        isSubagent: true,
      }),
    ).toBe("[审批·子任务] t3code · 子任务");

    expect(
      buildBarkFallbackSummary({
        kind: "failed",
        projectTitle: "t3code",
        threadTitle: "test",
        isSubagent: false,
        errorText: "API rate limit exceeded",
        maxChars: 20,
      }),
    ).toBe("API rate limit excee");
  });
});

describe("BarkNotificationService worker", () => {
  it.effect(
    "pushes Bark notifications with 58597 summaries and skips internal compact/subagent completions",
    () =>
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const sentBodies: Array<Record<string, unknown>> = [];
        const seenContexts: Array<BarkSummaryContext> = [];
        let currentProjection = makeThreadProjection();
        const drainVirtualTime = Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("20 millis");
          yield* Effect.yieldNow;
        });

        const layer = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(eventQueue),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: () => Effect.succeed(currentProjection as never),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({
                id: ProjectId.make("project-1"),
                title: "t3code",
              } as Project),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir: "/tmp/t3-bark-test",
          } as ServerConfig.ServerConfig["Service"]),
        );

        const service = yield* makeBarkNotificationService({
          readPolicy: () => barkPolicy(),
          settleDelayMs: 10,
          summarize: async (ctx) => {
            seenContexts.push(ctx);
            return ctx.kind === "completed"
              ? "修复桥接并完成单测"
              : ctx.kind === "approval"
                ? "需审批执行测试命令"
                : "执行遇到限流失败";
          },
          fetchImpl: (async (_url, init) => {
            sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
            return Response.json({ code: 200, message: "success" });
          }) as typeof fetch,
        }).pipe(Effect.provide(layer));

        yield* service.start();

        // 1. Completed run -> pushes active notification without url
        yield* Queue.offer(eventQueue, {
          type: "run.updated",
          threadId: ThreadId.make("thread-1"),
          payload: currentProjection.runs[0]!,
        } as unknown as OrchestrationV2DomainEvent);
        // Duplicate event for same run -> deduped
        yield* Queue.offer(eventQueue, {
          type: "run.updated",
          threadId: ThreadId.make("thread-1"),
          payload: currentProjection.runs[0]!,
        } as unknown as OrchestrationV2DomainEvent);

        yield* drainVirtualTime;
        expect(sentBodies).toHaveLength(1);
        expect(sentBodies[0]).toEqual({
          device_key: "testDeviceKey123",
          title: "[完成] t3code · 修复 MCP 延迟加载",
          body: "修复桥接并完成单测",
          group: "T3 Code",
          level: "active",
        });
        expect(sentBodies[0]).not.toHaveProperty("url");

        // 2. Pending approval -> pushes timeSensitive notification
        yield* Queue.offer(eventQueue, {
          type: "runtime-request.updated",
          threadId: ThreadId.make("thread-1"),
          payload: currentProjection.runtimeRequests[0]!,
        } as unknown as OrchestrationV2DomainEvent);

        yield* drainVirtualTime;
        expect(sentBodies).toHaveLength(2);
        expect(sentBodies[1]).toEqual({
          device_key: "testDeviceKey123",
          title: "[审批] t3code · 修复 MCP 延迟加载",
          body: "需审批执行测试命令",
          group: "T3 Code",
          level: "timeSensitive",
        });

        // 3. Internal /compact run -> skipped
        currentProjection = makeThreadProjection({
          userText: "/compact",
        });
        const compactRun = { ...currentProjection.runs[0]!, id: RunId.make("run-compact") };
        currentProjection = { ...currentProjection, runs: [compactRun] };
        yield* Queue.offer(eventQueue, {
          type: "run.updated",
          threadId: ThreadId.make("thread-1"),
          payload: compactRun,
        } as unknown as OrchestrationV2DomainEvent);

        // 4. Auto-resolved approval within debounce window -> cancelled, not sent
        const quickReq = {
          ...currentProjection.runtimeRequests[0]!,
          id: RuntimeRequestId.make("req-quick"),
          status: "pending" as const,
        };
        yield* Queue.offer(eventQueue, {
          type: "runtime-request.updated",
          threadId: ThreadId.make("thread-1"),
          payload: quickReq,
        } as unknown as OrchestrationV2DomainEvent);
        yield* Queue.offer(eventQueue, {
          type: "runtime-request.updated",
          threadId: ThreadId.make("thread-1"),
          payload: { ...quickReq, status: "resolved" },
        } as unknown as OrchestrationV2DomainEvent);

        yield* drainVirtualTime;
        expect(sentBodies).toHaveLength(2);
        expect(seenContexts).toHaveLength(2);
      }).pipe(Effect.scoped),
  );
});
