import {
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveRevertTurnCountByUserMessageId } from "../../session-logic";
import { deriveAvailableRevertTurnCounts } from "../ChatView.logic";

const NOW = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
const THREAD_ID = ThreadId.make("thread:rollover-ui");
const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const DRIVER = ProviderDriverKind.make("claudeAgent");

function makeCore(
  id: string,
  firstRunOrdinal: number,
  lastRunOrdinal: number,
  pruned = false,
): OrchestrationV2ProviderThread {
  return {
    id: ProviderThreadId.make(id),
    driver: DRIVER,
    providerInstanceId: INSTANCE_ID,
    providerSessionId: ProviderSessionId.make(`sess:${id}`),
    appThreadId: THREAD_ID,
    ownerNodeId: null,
    nativeThreadRef: { driver: DRIVER, nativeId: `native:${id}`, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal,
    lastRunOrdinal,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    ...(pruned ? { nativeHistoryPrunedAt: NOW } : {}),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeRunBundle(ordinal: number, coreId: string) {
  const runId = RunId.make(`run:${ordinal}`);
  const attemptId = RunAttemptId.make(`att:${ordinal}`);
  const turnId = ProviderTurnId.make(`pturn:${ordinal}`);
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: THREAD_ID,
    ordinal,
    providerInstanceId: INSTANCE_ID,
    modelSelection: { model: "claude-opus-4-6", instanceId: INSTANCE_ID },
    providerThreadId: ProviderThreadId.make(coreId),
    userMessageId: MessageId.make(`msg:${ordinal}`),
    rootNodeId: NodeId.make(`node:${ordinal}`),
    activeAttemptId: attemptId,
    status: "completed",
    requestedAt: NOW,
    startedAt: NOW,
    completedAt: NOW,
    checkpointId: CheckpointId.make(`ckpt:${ordinal}`),
    contextHandoffId: null,
  };
  const attempt: OrchestrationV2RunAttempt = {
    id: attemptId,
    runId,
    attemptOrdinal: 1,
    rootNodeId: NodeId.make(`node:${ordinal}`),
    providerInstanceId: INSTANCE_ID,
    providerThreadId: ProviderThreadId.make(coreId),
    providerTurnId: turnId,
    reason: "initial",
    status: "completed",
    startedAt: NOW,
    completedAt: NOW,
  };
  const turn: OrchestrationV2ProviderTurn = {
    id: turnId,
    nodeId: NodeId.make(`node:${ordinal}`),
    providerThreadId: ProviderThreadId.make(coreId),
    runAttemptId: attemptId,
    nativeTurnRef: { driver: DRIVER, nativeId: `nt:${ordinal}`, strength: "strong" },
    ordinal,
    status: "completed",
    startedAt: NOW,
    completedAt: NOW,
  };
  return { run, attempt, turn };
}

describe("Cross-core rollover revert eligibility", () => {
  it("allows revert on unpruned retired cores and blocks pruned archived cores", () => {
    const core1Pruned = makeCore("core-1", 1, 1, true);
    const core2Hot = makeCore("core-2", 2, 2, false);
    const core3Active = makeCore("core-3", 3, 3, false);

    const b1 = makeRunBundle(1, "core-1");
    const b2 = makeRunBundle(2, "core-2");
    const b3 = makeRunBundle(3, "core-3");

    const projection = {
      thread: {
        id: THREAD_ID,
        projectId: ProjectId.make("proj:1"),
        activeProviderThreadId: core3Active.id,
        modelSelection: { model: "claude-opus-4-6", instanceId: INSTANCE_ID },
      },
      providerThreads: [core1Pruned, core2Hot, core3Active],
      runs: [b1.run, b2.run, b3.run],
      attempts: [b1.attempt, b2.attempt, b3.attempt],
      providerTurns: [b1.turn, b2.turn, b3.turn],
      checkpoints: [b1, b2, b3].map(({ run }) => ({
        runId: run.id,
        appRunOrdinal: run.ordinal,
        status: "ready" as const,
      })),
      contextHandoffs: [],
    } as unknown as NonNullable<Parameters<typeof deriveAvailableRevertTurnCounts>[0]>;

    const available = deriveAvailableRevertTurnCounts(projection);
    expect(available.has(null)).toBe(false);
    expect(available.has(b1.run.id)).toBe(false);
    expect(available.get(b2.run.id)).toBe(2);
    expect(available.get(b3.run.id)).toBe(3);
  });

  it("maps the message after a rollover anchor to the anchor checkpoint without adding a revert button on rollover plumbing", () => {
    const scopeId = CheckpointScopeId.make("scope:1");
    const m1Id = MessageId.make("msg:1");
    const anchorId = MessageId.make("msg:anchor");
    const summaryId = MessageId.make("msg:summary");
    const m2Id = MessageId.make("msg:2");

    const result = deriveRevertTurnCountByUserMessageId({
      threadStartCheckpointAvailable: true,
      availableRevertTurnCounts: new Map<RunId | null, number>([
        [null, 0],
        [RunId.make("run:1"), 1],
        [RunId.make("run:3"), 3],
        [RunId.make("run:4"), 4],
      ]),
      checkpoints: [
        {
          scopeId,
          runId: RunId.make("run:1"),
          checkpointTurnCount: 1,
          status: "ready",
        },
        {
          scopeId,
          runId: RunId.make("run:3"),
          checkpointTurnCount: 3,
          status: "ready",
        },
        {
          scopeId,
          runId: RunId.make("run:4"),
          checkpointTurnCount: 4,
          status: "ready",
        },
      ] as unknown as Parameters<typeof deriveRevertTurnCountByUserMessageId>[0]["checkpoints"],
      timelineEntries: [
        {
          kind: "message",
          id: m1Id,
          createdAt: "2026-12-04T12:00:00.000Z",
          message: {
            id: m1Id,
            role: "user",
            text: "First formal prompt",
            runId: RunId.make("run:1"),
            inputIntent: "turn_start",
            createdAt: "2026-12-04T12:00:00.000Z",
            streaming: false,
          },
        },
        {
          kind: "message",
          id: summaryId,
          createdAt: "2026-12-04T12:01:00.000Z",
          message: {
            id: summaryId,
            role: "user",
            text: "Internal summary request",
            runId: RunId.make("run:2"),
            inputIntent: "turn_start",
            rolloverKind: "summary_request",
            createdAt: "2026-12-04T12:01:00.000Z",
            streaming: false,
          },
        },
        {
          kind: "message",
          id: anchorId,
          createdAt: "2026-12-04T12:02:00.000Z",
          message: {
            id: anchorId,
            role: "user",
            text: "Anchor prompt",
            runId: RunId.make("run:3"),
            inputIntent: "turn_start",
            rolloverKind: "anchor",
            createdAt: "2026-12-04T12:02:00.000Z",
            streaming: false,
          },
        },
        {
          kind: "message",
          id: m2Id,
          createdAt: "2026-12-04T12:03:00.000Z",
          message: {
            id: m2Id,
            role: "user",
            text: "Second formal prompt after rollover",
            runId: RunId.make("run:4"),
            inputIntent: "queued_turn",
            createdAt: "2026-12-04T12:03:00.000Z",
            streaming: false,
          },
        },
      ] as unknown as Parameters<typeof deriveRevertTurnCountByUserMessageId>[0]["timelineEntries"],
    });

    expect(result.get(m1Id)).toBe(0);
    expect(result.has(summaryId)).toBe(false);
    expect(result.has(anchorId)).toBe(false);
    // Rewinding m2 lands cleanly on the new core's anchor checkpoint (turn 3)!
    expect(result.get(m2Id)).toBe(3);
  });
});
