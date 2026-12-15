import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_CONTEXT_POLICY } from "../../auxModel/ContextPolicy.ts";
import { contextBoundaryOrdinal } from "../contextBoundary.ts";
import {
  countCoreCompactions,
  listFormalRollbackableUserRuns,
  planThreadRetention,
  prunableWorkItemTypes,
} from "../ThreadRetentionPlanner.ts";

const NOW = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
const THREAD_ID = ThreadId.make("thread:retention-test");
const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const SCOPE_ID = CheckpointScopeId.make("scope:1");

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const AGY_DRIVER = ProviderDriverKind.make("antigravity");

function makeCore(
  id: string,
  driver: OrchestrationV2ProviderThread["driver"],
  firstRunOrdinal: number,
  lastRunOrdinal: number,
  extra?: Partial<OrchestrationV2ProviderThread>,
): OrchestrationV2ProviderThread {
  return {
    id: ProviderThreadId.make(id),
    driver,
    providerInstanceId: INSTANCE_ID,
    providerSessionId: null,
    appThreadId: THREAD_ID,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: `native-${id}`, strength: "strong" },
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
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

function makeTurn(input: {
  readonly ordinal: number;
  readonly coreId: string;
  readonly text?: string;
  readonly intent?: "turn_start" | "queued_turn" | "steer" | "promoted_queued_to_steer";
  readonly createdBy?: "user" | "agent";
  readonly rolloverKind?: "summary_request" | "anchor";
  readonly freshContext?: boolean;
  readonly status?: OrchestrationV2Run["status"];
  readonly withCompaction?: boolean;
}) {
  const runId = RunId.make(`run:${input.ordinal}`);
  const msgId = MessageId.make(`msg:${input.ordinal}`);
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: THREAD_ID,
    ordinal: input.ordinal,
    providerInstanceId: INSTANCE_ID,
    modelSelection: { model: "claude-opus-4-6", instanceId: INSTANCE_ID },
    providerThreadId: ProviderThreadId.make(input.coreId),
    userMessageId: msgId,
    rootNodeId: NodeId.make(`node:${input.ordinal}`),
    activeAttemptId: null,
    status: input.status ?? "completed",
    requestedAt: NOW,
    startedAt: NOW,
    completedAt: NOW,
    checkpointId: CheckpointId.make(`ckpt:${input.ordinal}`),
    contextHandoffId: null,
    ...(input.freshContext ? { freshContext: true } : {}),
    ...(input.rolloverKind ? { rolloverKind: input.rolloverKind } : {}),
  };
  const message: OrchestrationV2ConversationMessage = {
    id: msgId,
    threadId: THREAD_ID,
    runId,
    nodeId: NodeId.make(`node:${input.ordinal}`),
    role: "user",
    text: input.text ?? `User message ${input.ordinal}`,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === "agent" ? "server" : "web",
    ...(input.rolloverKind ? { rolloverKind: input.rolloverKind } : {}),
    createdAt: NOW,
    updatedAt: NOW,
  };
  const items: OrchestrationV2TurnItem[] = [
    {
      id: TurnItemId.make(`ti:u:${input.ordinal}`),
      threadId: THREAD_ID,
      runId,
      nodeId: NodeId.make(`node:${input.ordinal}`),
      providerThreadId: ProviderThreadId.make(input.coreId),
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal * 10,
      status: "completed",
      title: null,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
      type: "user_message",
      messageId: msgId,
      inputIntent: input.intent ?? "turn_start",
      createdBy: input.createdBy ?? "user",
      creationSource: input.createdBy === "agent" ? "server" : "web",
      ...(input.rolloverKind ? { rolloverKind: input.rolloverKind } : {}),
      ...(input.freshContext ? { freshContext: true } : {}),
      text: message.text,
      attachments: [],
    },
  ];
  if (input.withCompaction) {
    items.push({
      id: TurnItemId.make(`ti:c:${input.ordinal}`),
      threadId: THREAD_ID,
      runId,
      nodeId: null,
      providerThreadId: ProviderThreadId.make(input.coreId),
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal * 10 + 1,
      status: "completed",
      title: null,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
      type: "compaction",
      driver: CLAUDE_DRIVER,
    });
  }
  const checkpoint: OrchestrationV2Checkpoint = {
    id: CheckpointId.make(`ckpt:${input.ordinal}`),
    threadId: THREAD_ID,
    scopeId: SCOPE_ID,
    runId,
    nodeId: NodeId.make(`node:${input.ordinal}`),
    parentCheckpointId: null,
    ordinalWithinScope: input.ordinal,
    appRunOrdinal: input.ordinal,
    ref: CheckpointRef.make(`refs/t3/checkpoints/${input.ordinal}`),
    status: "ready",
    files: [],
    capturedAt: NOW,
  };
  return { run, message, items, checkpoint };
}

describe("ThreadRetentionPlanner", () => {
  it("counts only formal rollbackable user turns, excluding steers, /compact, rollover plumbing, and rolled-back runs", () => {
    const turns = [
      makeTurn({ ordinal: 1, coreId: "core-1" }),
      makeTurn({ ordinal: 2, coreId: "core-1", intent: "steer" }),
      makeTurn({ ordinal: 3, coreId: "core-1", text: "/compact", withCompaction: true }),
      makeTurn({
        ordinal: 4,
        coreId: "core-1",
        createdBy: "agent",
        rolloverKind: "summary_request",
      }),
      makeTurn({
        ordinal: 5,
        coreId: "core-2",
        createdBy: "agent",
        rolloverKind: "anchor",
        freshContext: true,
      }),
      makeTurn({ ordinal: 6, coreId: "core-2", intent: "queued_turn" }),
      makeTurn({ ordinal: 7, coreId: "core-2", status: "rolled_back" }),
      makeTurn({ ordinal: 8, coreId: "core-2", intent: "promoted_queued_to_steer" }),
    ];

    const formal = listFormalRollbackableUserRuns({
      runs: turns.map((t) => t.run),
      messages: turns.map((t) => t.message),
      turnItems: turns.flatMap((t) => t.items),
      checkpoints: turns.map((t) => t.checkpoint),
    });
    expect(formal.map((r) => r.ordinal)).toEqual([6, 1]);
  });

  it("protects retired core while any of the last 5 formal turns live on it, then retires it once 5 new formal turns complete on the new core", () => {
    // Core 1 has 8 formal turns (with compaction on turn 6); rolled over at anchor 9 to Core 2.
    const baseTurns = [
      makeTurn({ ordinal: 1, coreId: "core-1" }),
      makeTurn({ ordinal: 2, coreId: "core-1" }),
      makeTurn({ ordinal: 3, coreId: "core-1" }),
      makeTurn({ ordinal: 4, coreId: "core-1" }),
      makeTurn({ ordinal: 5, coreId: "core-1" }),
      makeTurn({ ordinal: 6, coreId: "core-1", withCompaction: true }),
      makeTurn({ ordinal: 7, coreId: "core-1" }),
      makeTurn({ ordinal: 8, coreId: "core-1" }),
      makeTurn({
        ordinal: 9,
        coreId: "core-2",
        createdBy: "agent",
        rolloverKind: "anchor",
        freshContext: true,
      }),
      makeTurn({ ordinal: 10, coreId: "core-2" }),
    ];

    const core1 = makeCore("core-1", CLAUDE_DRIVER, 1, 8);
    const core2 = makeCore("core-2", CLAUDE_DRIVER, 9, 10);

    // Stage A: Core 2 only has 1 formal turn (10), so hot 5 turns are [10, 8, 7, 6, 5].
    // Core 1 MUST remain protected for cross-core rollback!
    const planA = planThreadRetention({
      activeProviderThreadId: core2.id,
      activeProviderSupportsRollback: true,
      policy: DEFAULT_CONTEXT_POLICY.rollover,
      providerThreads: [core1, core2],
      runs: baseTurns.map((t) => t.run),
      messages: baseTurns.map((t) => t.message),
      turnItems: baseTurns.flatMap((t) => t.items),
      checkpoints: baseTurns.map((t) => t.checkpoint),
    });
    expect(planA.hotFormalRunIds).toEqual([
      RunId.make("run:10"),
      RunId.make("run:8"),
      RunId.make("run:7"),
      RunId.make("run:6"),
      RunId.make("run:5"),
    ]);
    expect(planA.protectedProviderThreadIds.has(core1.id)).toBe(true);
    expect(planA.retiredCoresToDeleteNative).toEqual([]);
    // Archived work items strictly older than hotZoneMinOrdinal (5) can already be pruned.
    expect(planA.runIdsToPruneWorkItems).toEqual([
      RunId.make("run:1"),
      RunId.make("run:2"),
      RunId.make("run:3"),
      RunId.make("run:4"),
    ]);

    // Stage B: 4 more formal turns complete on Core 2 (11..14) -> hot 5 turns are [14, 13, 12, 11, 10], all on Core 2!
    const extraTurns = [
      makeTurn({ ordinal: 11, coreId: "core-2" }),
      makeTurn({ ordinal: 12, coreId: "core-2" }),
      makeTurn({ ordinal: 13, coreId: "core-2" }),
      makeTurn({ ordinal: 14, coreId: "core-2" }),
    ];
    const allTurns = [...baseTurns, ...extraTurns];
    const core2Updated = makeCore("core-2", CLAUDE_DRIVER, 9, 14);
    const planB = planThreadRetention({
      activeProviderThreadId: core2Updated.id,
      activeProviderSupportsRollback: true,
      policy: DEFAULT_CONTEXT_POLICY.rollover,
      providerThreads: [core1, core2Updated],
      runs: allTurns.map((t) => t.run),
      messages: allTurns.map((t) => t.message),
      turnItems: allTurns.flatMap((t) => t.items),
      checkpoints: allTurns.map((t) => t.checkpoint),
    });
    expect(planB.protectedProviderThreadIds.has(core1.id)).toBe(false);
    expect(planB.retiredCoresToDeleteNative.map((c) => c.id)).toEqual([core1.id]);
    // All pre-rollover runs (1..9) are now strictly before hotZoneMinOrdinal (10) and at/before anchor (9).
    expect(planB.runIdsToPruneWorkItems).toContain(RunId.make("run:8"));
    expect(planB.runIdsToPruneWorkItems).not.toContain(RunId.make("run:10"));
  });

  it("retires Antigravity native cores and prunes retired-core work items immediately once the new core completes its first run", () => {
    const turns = [
      makeTurn({ ordinal: 1, coreId: "agy-1", withCompaction: true }),
      makeTurn({
        ordinal: 2,
        coreId: "agy-2",
        createdBy: "agent",
        rolloverKind: "anchor",
        freshContext: true,
      }),
      makeTurn({ ordinal: 3, coreId: "agy-2" }),
      makeTurn({ ordinal: 4, coreId: "agy-2", withCompaction: true }),
      makeTurn({ ordinal: 5, coreId: "agy-2" }),
    ];
    const agy1 = makeCore("agy-1", AGY_DRIVER, 1, 1);
    const agy2 = makeCore("agy-2", AGY_DRIVER, 2, 5);

    const plan = planThreadRetention({
      activeProviderThreadId: agy2.id,
      activeProviderSupportsRollback: false,
      policy: DEFAULT_CONTEXT_POLICY.rollover,
      providerThreads: [agy1, agy2],
      runs: turns.map((t) => t.run),
      messages: turns.map((t) => t.message),
      turnItems: turns.flatMap((t) => t.items),
      checkpoints: turns.map((t) => t.checkpoint),
    });
    expect(plan.hotFormalRunIds).toEqual([]);
    expect(plan.hotZoneMinOrdinal).toBeNull();
    expect(plan.retiredCoresToDeleteNative.map((c) => c.id)).toEqual([agy1.id]);
    // Non-rollbackable Option A: retired core runs (run:1) and active-core pre-compaction runs
    // (run:2, run:3) are pruned, while active core's post-compaction segment (run:4, run:5) stays.
    expect(plan.runIdsToPruneWorkItems).toEqual([
      RunId.make("run:1"),
      RunId.make("run:2"),
      RunId.make("run:3"),
    ]);
  });

  it("never deletes a retired core whose nativeId is still used by the active core and deduplicates nativeIds", () => {
    const turns = [
      makeTurn({ ordinal: 1, coreId: "agy-1" }),
      makeTurn({ ordinal: 2, coreId: "agy-2" }),
      makeTurn({ ordinal: 3, coreId: "agy-3" }),
    ];
    const sharedWithActive = makeCore("agy-1", AGY_DRIVER, 1, 1);
    const retiredDupA = makeCore("agy-2", AGY_DRIVER, 2, 2);
    const active = {
      ...makeCore("agy-3", AGY_DRIVER, 3, 3),
      nativeThreadRef: sharedWithActive.nativeThreadRef,
    };
    const retiredDupB = {
      ...makeCore("agy-2-dup", AGY_DRIVER, 2, 2),
      nativeThreadRef: retiredDupA.nativeThreadRef,
    };

    const plan = planThreadRetention({
      activeProviderThreadId: active.id,
      activeProviderSupportsRollback: false,
      policy: DEFAULT_CONTEXT_POLICY.rollover,
      providerThreads: [sharedWithActive, retiredDupA, retiredDupB, active],
      runs: turns.map((t) => t.run),
      messages: turns.map((t) => t.message),
      turnItems: turns.flatMap((t) => t.items),
      checkpoints: turns.map((t) => t.checkpoint),
    });
    expect(plan.retiredCoresToDeleteNative.map((c) => c.id)).toEqual([retiredDupA.id]);
  });

  it("ignores rolled-back compactions and rolled-back or failed rollover anchors in boundary calculations", () => {
    const t1 = makeTurn({ ordinal: 1, coreId: "core-1", withCompaction: true });
    const t2 = makeTurn({
      ordinal: 2,
      coreId: "core-1",
      withCompaction: true,
      status: "rolled_back",
    });
    const anchorRolledBack = makeTurn({
      ordinal: 3,
      coreId: "core-2",
      createdBy: "agent",
      rolloverKind: "anchor",
      freshContext: true,
      status: "rolled_back",
    });
    const anchorFailed = makeTurn({
      ordinal: 4,
      coreId: "core-3",
      createdBy: "agent",
      rolloverKind: "anchor",
      freshContext: true,
      status: "failed",
    });

    expect(
      countCoreCompactions({
        providerThreadId: ProviderThreadId.make("core-1"),
        runs: [t1.run, t2.run],
        turnItems: [...t1.items, ...t2.items],
      }),
    ).toBe(1);

    expect(
      contextBoundaryOrdinal({
        runs: [t1.run, anchorRolledBack.run, anchorFailed.run],
        turnItems: [...t1.items, ...anchorRolledBack.items, ...anchorFailed.items],
      }),
    ).toBe(0);

    expect(prunableWorkItemTypes(true)).not.toContain("proposed_plan");
    expect(prunableWorkItemTypes(false)).toContain("proposed_plan");
  });
});
