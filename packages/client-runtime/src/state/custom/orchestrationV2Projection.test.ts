import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { applyOrchestrationV2ProjectionEvent } from "../orchestrationV2Projection.ts";

const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const threadId = ThreadId.make("thread-reducer");
const emptyProjection = {
  thread: {
    id: threadId,
    projectId: ProjectId.make("project-reducer"),
    title: "Reducer",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: now,
} as OrchestrationV2ThreadProjection;

const providerThread = (
  id: string,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread =>
  ({
    id: ProviderThreadId.make(id),
    driver: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }) as OrchestrationV2ProviderThread;

describe("provider-thread.updated (custom)", () => {
  it("does not let archived, closed, or pruned retired cores reclaim activeProviderThreadId and preserves rollover metadata", () => {
    const activeId = ProviderThreadId.make("provider-thread-active");
    const retiredId = ProviderThreadId.make("provider-thread-retired");
    const withActive = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-active-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread(activeId, { pendingRollover: true }),
    } as OrchestrationV2DomainEvent);
    expect(withActive?.thread.activeProviderThreadId).toBe(activeId);

    const afterPrune = applyOrchestrationV2ProjectionEvent(withActive, {
      id: "event-retired-pruned",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread(retiredId, {
        status: "archived",
        nativeHistoryPrunedAt: now,
        freedNativeBytes: 1024,
      }),
    } as OrchestrationV2DomainEvent);
    expect(afterPrune?.thread.activeProviderThreadId).toBe(activeId);

    const afterClose = applyOrchestrationV2ProjectionEvent(afterPrune, {
      id: "event-retired-closed",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread("provider-thread-closed", { status: "closed" }),
    } as OrchestrationV2DomainEvent);
    expect(afterClose?.thread.activeProviderThreadId).toBe(activeId);

    const afterAdapterSync = applyOrchestrationV2ProjectionEvent(afterClose, {
      id: "event-active-adapter-sync",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread(activeId),
    } as OrchestrationV2DomainEvent);
    const activeAfterSync = afterAdapterSync?.providerThreads.find((pt) => pt.id === activeId);
    expect(activeAfterSync?.pendingRollover).toBe(true);
  });
});
