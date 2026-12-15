import { assert, describe, it } from "@effect/vitest";
import {
  ContextHandoffId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { hasForeignHandoffSource } from "./orchestrationHooks.ts";

const now = DateTime.makeUnsafe("2026-09-17T00:00:00Z");
const threadId = ThreadId.make("thread:handoff");
const sourceThreadId = ProviderThreadId.make("provider-thread:source");
const sourceProviderThread: OrchestrationV2ProviderThread = {
  id: sourceThreadId,
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    strength: "strong",
    nativeId: "native:target",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};
const handoff: OrchestrationV2ContextHandoff = {
  id: ContextHandoffId.make("handoff:one"),
  threadId,
  targetRunId: RunId.make("run:target"),
  fromProviderThreadIds: [],
  toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
  coveredRunOrdinals: { from: 1, to: 2 },
  strategy: "full_thread_summary",
  status: "ready",
  summaryMessageId: null,
  summaryText: "",
  history: {
    messages: [
      {
        itemId: TurnItemId.make("item:one"),
        role: "user",
        text: "Preserve every line.",
        threadId,
        runId: RunId.make("run:source"),
        providerThreadId: sourceThreadId,
        status: "interrupted",
        kind: "user_message",
      },
    ],
    coverage: "Historical context; retrieve thread:handoff with t3_thread_read.",
    omittedItems: 0,
  },
  createdByProviderInstanceId: null,
  createdAt: now,
  updatedAt: now,
};

describe("handoff budget custom", () => {
  it("identifies foreign history in an old handoff by the original message binding", () => {
    const projection = { contextTransfers: [], runs: [], providerThreads: [sourceProviderThread] };
    const claude = ProviderInstanceId.make("custom-claude");
    assert.isTrue(hasForeignHandoffSource(projection, [handoff], claude));
    assert.isFalse(hasForeignHandoffSource(projection, [], claude));
    assert.isFalse(
      hasForeignHandoffSource(projection, [handoff], sourceProviderThread.providerInstanceId),
    );
  });
});
