import { TurnItemId, type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../../session-logic";
import { makeStreamingTimelineFixture } from "../../../test-fixtures";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
} from "../MessagesTimeline.logic";

describe("deriveMessagesTimelineRows (custom)", () => {
  it("shows each compaction trigger as one live status, then a reasoned token divider", () => {
    const fixture = makeStreamingTimelineFixture();
    const [history0, history1, history2, liveUser, , liveAssistant] = fixture.visibleTurnItems;
    if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    const compactPrompt = (
      idleCompaction: "beforeCacheExpires" | "onReturn" | "contextGuardian" | undefined,
    ) => ({
      ...liveUser,
      item: { ...liveUser.item, text: "/compact", idleCompaction },
    });
    const compaction = {
      ...liveAssistant,
      item: {
        ...liveAssistant.item,
        type: "compaction" as const,
        driver: null,
        beforeTokenCount: 899_000,
      },
    };
    const rowsFor = (visibleTurnItems: OrchestrationV2ProjectedTurnItem[], isWorking = true) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [history0!, history1!, history2!, ...visibleTurnItems],
          optimisticMessages: [],
        }),
        isWorking,
        runningRunId: fixture.runId,
        latestRun: {
          runId: fixture.runId,
          status: isWorking ? "running" : "completed",
          startedAt: fixture.time(5),
          completedAt: isWorking ? null : fixture.time(9),
        },
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    // Only compacting on return holds a sent message back, so only it speaks through the working
    // row; the others keep their live divider.
    for (const [reason, live, title] of [
      [
        "beforeCacheExpires",
        {
          kind: "context-compaction",
          active: true,
          label: "Compacting before the cache expires…",
        },
        "Auto-compacted before cache expiry",
      ],
      [
        "contextGuardian",
        {
          kind: "context-compaction",
          active: true,
          label: "Auto-compacting context…",
        },
        "Auto-compacted context",
      ],
      ["onReturn", { kind: "working", compacting: true }, "Context compacted before sending"],
      [undefined, { kind: "context-compaction", active: true }, undefined],
    ] as const) {
      const prompt = compactPrompt(reason);
      for (const rows of [rowsFor([prompt]), rowsFor([prompt, compaction])]) {
        const liveRows = rows.slice(
          rows.findIndex((row) => row.id.includes("history-assistant")) + 1,
        );
        expect(liveRows).toMatchObject([live]);
      }
      const completed = rowsFor(
        [
          prompt,
          {
            ...compaction,
            item: { ...compaction.item, status: "completed", afterTokenCount: 19_000 },
          },
        ],
        false,
      );
      const liveRows = completed.slice(
        completed.findIndex((row) => row.id.includes("history-assistant")) + 1,
      );
      expect(liveRows).toMatchObject([
        {
          kind: "context-compaction",
          active: false,
          tokenCounts: { before: "899K", after: "19K" },
        },
      ]);
      expect(liveRows[0]?.kind === "context-compaction" ? liveRows[0].title : null).toBe(title);
      const terminalCompaction = {
        ...compaction,
        item: { ...compaction.item, status: "completed" as const, afterTokenCount: 19_000 },
      };
      const finishingRows = rowsFor([prompt, terminalCompaction]);
      const finishingLiveRows = finishingRows.slice(
        finishingRows.findIndex((row) => row.id.includes("history-assistant")) + 1,
      );
      expect(finishingLiveRows).toEqual(liveRows);
      const continuingRows = rowsFor([
        prompt,
        terminalCompaction,
        { ...liveAssistant, item: { ...liveAssistant.item, id: TurnItemId.make("continued") } },
      ]);
      expect(continuingRows.filter((row) => row.kind === "context-compaction")).toHaveLength(1);
      expect(continuingRows.filter((row) => row.kind === "working")).toMatchObject([
        { kind: "working" },
      ]);
      expect(continuingRows.some((row) => row.kind === "working" && row.compacting)).toBe(false);
      const retries = rowsFor(
        [
          prompt,
          {
            ...compaction,
            item: { ...compaction.item, status: "failed", summary: "retry needed" },
          },
          {
            ...compaction,
            item: {
              ...compaction.item,
              id: TurnItemId.make("retry-compaction"),
              status: "completed",
            },
          },
        ],
        false,
      ).filter((row) => row.kind === "context-compaction");
      expect(retries).toHaveLength(2);
      expect(retries[0]).toMatchObject({ failed: true, failure: "retry needed" });
      expect(new Set(retries.map((row) => row.id)).size).toBe(2);
      const stable = computeStableMessagesTimelineRows(retries, { result: [], byId: new Map() });
      expect(computeStableMessagesTimelineRows(retries, stable).result).toEqual(retries);
    }
  });
});
