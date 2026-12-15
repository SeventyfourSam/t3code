import * as C from "@t3tools/contracts";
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
import * as Bark from "./BarkNotificationService.ts";

const NOW = DateTime.makeUnsafe("2026-12-05T08:00:00.000Z");
const barkPolicy = (): ContextPolicyConfig => ({
  ...DEFAULT_CONTEXT_POLICY,
  notifications: {
    bark: {
      ...DEFAULT_CONTEXT_POLICY.notifications.bark,
      enabled: true,
      url: "https://api.day.app/testDeviceKey123/",
      group: "T3 Code",
    },
  },
});

function makeProjection(userText = "帮我排查为什么压缩后还有 47K") {
  const threadId = C.ThreadId.make("thread-1");
  const runId = C.RunId.make("run-1");
  const userMsgId = C.MessageId.make("msg-user-1");
  const requestId = C.RuntimeRequestId.make("req-1");
  return {
    thread: {
      id: threadId,
      projectId: C.ProjectId.make("project-1"),
      title: "修复 MCP 延迟加载",
      lineage: {
        parentThreadId: null,
        rootThreadId: threadId,
        relationshipToParent: null,
        depth: 0,
      },
      archivedAt: null,
      deletedAt: null,
    },
    runs: [
      { id: runId, threadId, ordinal: 1, userMessageId: userMsgId, status: "completed" as const },
    ],
    messages: [
      { id: userMsgId, threadId, runId, role: "user", text: userText, createdAt: NOW },
      {
        id: C.MessageId.make("msg-assistant-1"),
        threadId,
        runId,
        role: "assistant",
        text: "已修复 stdio 桥接未转发 deferred 头的问题，测试全部通过。",
        createdAt: NOW,
      },
    ],
    runtimeRequests: [{ id: requestId, kind: "command", status: "pending" as const }],
    turnItems: [
      {
        id: C.TurnItemId.make("item-approval"),
        threadId,
        runId,
        type: "approval_request",
        requestId,
        prompt: "Run npm test",
        reason: "Verify fixes",
      },
      {
        id: C.TurnItemId.make("item-error"),
        threadId,
        runId,
        type: "error",
        failure: { message: "API rate limit exceeded" },
      },
    ],
  } as unknown as Pick<
    C.OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "runtimeRequests" | "turnItems"
  >;
}

describe("BarkNotificationService helpers", () => {
  it("parses Bark URLs into push endpoint and device key", () => {
    expect(Bark.parseBarkTarget("https://api.day.app/abcDEF123/")).toEqual({
      endpoint: "https://api.day.app/push",
      deviceKey: "abcDEF123",
    });
    expect(Bark.parseBarkTarget("https://bark.example.com/sub/my%20key")).toEqual({
      endpoint: "https://bark.example.com/sub/push",
      deviceKey: "my key",
    });
    for (const bad of ["", "https://user:pass@api.day.app/key", "https://api.day.app/"])
      expect(Bark.parseBarkTarget(bad)).toBeNull();
  });

  it("normalizes and clamps summaries strictly to maxChars", () => {
    expect(Bark.normalizeBarkSummary("摘要：“已修复 MCP 桥接并跑通所有单测！”\n补充说明", 20)).toBe(
      "已修复 MCP 桥接并跑通所有单测",
    );
    expect(
      Array.from(Bark.normalizeBarkSummary("这是一段非常长非常长超过二十个字的状态描述文本", 20))
        .length,
    ).toBe(20);
  });

  it("formats notification titles and fallbacks cleanly", () => {
    expect(
      Bark.buildBarkNotificationTitle({
        kind: "completed",
        projectTitle: "t3code",
        threadTitle: "修复 MCP 延迟加载",
        isSubagent: false,
      }),
    ).toBe("[完成] t3code · 修复 MCP 延迟加载");
    expect(
      Bark.buildBarkNotificationTitle({
        kind: "approval",
        projectTitle: "t3code",
        threadTitle: "子任务",
        isSubagent: true,
      }),
    ).toBe("[审批·子任务] t3code · 子任务");
    expect(
      Bark.buildBarkFallbackSummary({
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
        const eventQueue = yield* Queue.unbounded<C.OrchestrationV2DomainEvent>();
        const sentBodies: Record<string, unknown>[] = [];
        const seenContexts: Bark.BarkSummaryContext[] = [];
        let current = makeProjection();
        const drain = Effect.yieldNow.pipe(
          Effect.andThen(TestClock.adjust("20 millis")),
          Effect.andThen(Effect.yieldNow),
        );
        const layer = Layer.mergeAll(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamDomainEvents: Stream.fromQueue(eventQueue),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadRecords: () => Effect.succeed(current as never),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ProjectService.ProjectService, {
            getById: () =>
              Effect.succeedSome({
                id: C.ProjectId.make("project-1"),
                title: "t3code",
              } as C.Project),
          } as unknown as ProjectService.ProjectService["Service"]),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir: "/tmp/t3-bark-test",
          } as ServerConfig.ServerConfig["Service"]),
        );

        const service = yield* Bark.make({
          readPolicy: barkPolicy,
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
        const emit = (type: string, payload: unknown) =>
          Queue.offer(eventQueue, {
            type,
            threadId: C.ThreadId.make("thread-1"),
            payload,
          } as unknown as C.OrchestrationV2DomainEvent);

        yield* emit("run.updated", current.runs[0]!);
        yield* emit("run.updated", current.runs[0]!);
        yield* drain;
        expect(sentBodies).toEqual([
          {
            device_key: "testDeviceKey123",
            title: "[完成] t3code · 修复 MCP 延迟加载",
            body: "修复桥接并完成单测",
            group: "T3 Code",
            level: "active",
          },
        ]);
        expect(sentBodies[0]).not.toHaveProperty("url");

        yield* emit("runtime-request.updated", current.runtimeRequests[0]!);
        yield* drain;
        expect(sentBodies).toHaveLength(2);
        expect(sentBodies[1]).toEqual({
          device_key: "testDeviceKey123",
          title: "[审批] t3code · 修复 MCP 延迟加载",
          body: "需审批执行测试命令",
          group: "T3 Code",
          level: "timeSensitive",
        });

        current = makeProjection("/compact");
        const compactRun = { ...current.runs[0]!, id: C.RunId.make("run-compact") };
        current = { ...current, runs: [compactRun] };
        yield* emit("run.updated", compactRun);
        const quickReq = {
          ...current.runtimeRequests[0]!,
          id: C.RuntimeRequestId.make("req-quick"),
          status: "pending" as const,
        };
        yield* emit("runtime-request.updated", quickReq);
        yield* emit("runtime-request.updated", { ...quickReq, status: "resolved" });
        yield* drain;
        expect(sentBodies).toHaveLength(2);
        expect(seenContexts).toHaveLength(2);
      }).pipe(Effect.scoped),
  );
});
