import {
  CheckpointScopeId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { deriveRevertTurnCountByUserMessageId } from "~/session-logic";
import { deriveAvailableRevertTurnCounts } from "../../ChatView.logic";

const NOW = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
const INSTANCE = ProviderInstanceId.make("claudeAgent");
const DRIVER = ProviderDriverKind.make("claudeAgent");

describe("Cross-core rollover revert eligibility", () => {
  it("allows revert on unpruned retired cores and blocks pruned archived cores", () => {
    const cores = [1, 2, 3].map((n) => ({
      id: ProviderThreadId.make(`core-${n}`),
      driver: DRIVER,
      providerInstanceId: INSTANCE,
      providerSessionId: ProviderSessionId.make(`sess:core-${n}`),
      ownerNodeId: null,
      nativeThreadRef: {
        driver: DRIVER,
        nativeId: `native:core-${n}`,
        strength: "strong" as const,
      },
      status: "idle" as const,
      firstRunOrdinal: n,
      lastRunOrdinal: n,
      ...(n === 1 ? { nativeHistoryPrunedAt: NOW } : {}),
    }));
    const items = [1, 2, 3].map((n) => {
      const runId = RunId.make(`run:${n}`),
        attemptId = RunAttemptId.make(`att:${n}`),
        turnId = ProviderTurnId.make(`pturn:${n}`),
        providerThreadId = cores[n - 1]!.id;
      return {
        run: { id: runId, ordinal: n, activeAttemptId: attemptId },
        attempt: { id: attemptId, providerTurnId: turnId },
        turn: { id: turnId, providerThreadId, runAttemptId: attemptId, ordinal: n },
        checkpoint: { runId, appRunOrdinal: n, status: "ready" as const },
      };
    });
    const available = deriveAvailableRevertTurnCounts({
      thread: {
        id: ThreadId.make("thread:rollover-ui"),
        projectId: ProjectId.make("proj:1"),
        activeProviderThreadId: cores[2]!.id,
        modelSelection: { model: "claude-opus-4-6", instanceId: INSTANCE },
      },
      providerThreads: cores,
      runs: items.map((x) => x.run),
      attempts: items.map((x) => x.attempt),
      providerTurns: items.map((x) => x.turn),
      checkpoints: items.map((x) => x.checkpoint),
      contextHandoffs: [],
    } as unknown as NonNullable<Parameters<typeof deriveAvailableRevertTurnCounts>[0]>);

    expect(available.has(null)).toBe(false);
    expect(available.has(items[0]!.run.id)).toBe(false);
    expect(available.get(items[1]!.run.id)).toBe(2);
    expect(available.get(items[2]!.run.id)).toBe(3);
  });

  it("maps the message after a rollover anchor to the anchor checkpoint without adding a revert button on rollover plumbing", () => {
    const scopeId = CheckpointScopeId.make("scope:1");
    const [m1, summary, anchor, m2] = ["msg:1", "msg:summary", "msg:anchor", "msg:2"].map((s) =>
      MessageId.make(s),
    ) as [MessageId, MessageId, MessageId, MessageId];
    const row = (id: MessageId, min: number, text: string, run: number, extra = {}) => {
      const createdAt = `2026-12-04T12:0${min}:00.000Z`;
      return {
        kind: "message",
        id,
        createdAt,
        message: {
          id,
          role: "user",
          text,
          runId: RunId.make(`run:${run}`),
          inputIntent: "turn_start",
          createdAt,
          streaming: false,
          ...extra,
        },
      };
    };
    const result = deriveRevertTurnCountByUserMessageId({
      threadStartCheckpointAvailable: true,
      availableRevertTurnCounts: new Map<RunId | null, number>([
        [null, 0],
        ...([1, 3, 4] as const).map((n) => [RunId.make(`run:${n}`), n] as const),
      ]),
      checkpoints: [1, 3, 4].map((n) => ({
        scopeId,
        runId: RunId.make(`run:${n}`),
        checkpointTurnCount: n,
        status: "ready",
      })) as unknown as Parameters<typeof deriveRevertTurnCountByUserMessageId>[0]["checkpoints"],
      timelineEntries: [
        row(m1, 0, "First formal prompt", 1),
        row(summary, 1, "Internal summary request", 2, { rolloverKind: "summary_request" }),
        row(anchor, 2, "Anchor prompt", 3, { rolloverKind: "anchor" }),
        row(m2, 3, "Second formal prompt after rollover", 4, { inputIntent: "queued_turn" }),
      ] as unknown as Parameters<typeof deriveRevertTurnCountByUserMessageId>[0]["timelineEntries"],
    });

    expect(result.get(m1)).toBe(0);
    expect(result.has(summary)).toBe(false);
    expect(result.has(anchor)).toBe(false);
    expect(result.get(m2)).toBe(3);
  });
});
