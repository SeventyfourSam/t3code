import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  projectDomainEventForWire,
  projectTurnItemForDetail,
  projectTurnItemForWire,
} from "../WireProjection.ts";

const at = DateTime.makeUnsafe("2026-08-13T00:00:01.000Z");

describe("orchestration V2 wire projection custom", () => {
  it("strips contextGuardian idleCompaction from wire payloads while preserving upstream values", () => {
    const userItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> = {
      id: TurnItemId.make("tool-1"),
      type: "user_message",
      threadId: ThreadId.make("thread-1"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      messageId: MessageId.make("context-guardian:short_idle:t1:r1"),
      text: "/compact",
      attachments: [],
      inputIntent: "turn_start",
      createdBy: "agent",
      creationSource: "server",
      idleCompaction: "contextGuardian",
    };
    expect(projectTurnItemForWire(userItem)).not.toHaveProperty("idleCompaction");
    expect(projectTurnItemForDetail(userItem)).not.toHaveProperty("idleCompaction");

    const beforeExpiryItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> = {
      ...userItem,
      idleCompaction: "beforeCacheExpires",
    };
    expect(projectTurnItemForWire(beforeExpiryItem)).toMatchObject({
      idleCompaction: "beforeCacheExpires",
    });

    const msgEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("cg-msg"),
      type: "message.updated",
      threadId: userItem.threadId,
      occurredAt: at,
      payload: {
        id: MessageId.make("context-guardian:short_idle:t1:r1"),
        threadId: userItem.threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "/compact",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "contextGuardian",
        createdAt: at,
        updatedAt: at,
      },
    };
    expect(projectDomainEventForWire(msgEvent).payload).not.toHaveProperty("idleCompaction");
  });
});
