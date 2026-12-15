import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { composerTurnMetrics } from "../composerMetrics.ts";
import type { ThreadStructure } from "../models.ts";
import { v2Projection } from "../orchestrationV2TestFixtures.ts";

describe("composerTurnMetrics (custom)", () => {
  it("averages native output over the completed turn and clears readings on a provider switch", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const lastTurnAt = "2026-10-30T14:23:02.000Z";
    const start = DateTime.makeUnsafe(lastTurnAt);
    const providerThreadId = ProviderThreadId.make("provider-thread-current");
    const selection = { instanceId: claude, model: "claude-opus-4-6" };
    const current = {
      ...v2Projection,
      thread: {
        ...v2Projection.thread,
        providerInstanceId: claude,
        modelSelection: selection,
        activeProviderThreadId: providerThreadId,
      },
      providerThreads: [
        {
          id: providerThreadId,
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claude,
          contextUsage: null,
          updatedAt: start,
        },
      ],
      providerTurns: [
        {
          providerThreadId,
          runAttemptId: "attempt-1",
          status: "completed" as const,
          startedAt: start,
          completedAt: DateTime.add(start, { seconds: 5 }),
          tokenUsage: { usedTokens: 800, maxTokens: 1000, updatedAt: lastTurnAt },
          turnTokenUsage: {
            usageScope: "main_agent" as const,
            usageStatus: "complete" as const,
            inputTokens: 500,
            cachedInputTokens: 405,
            outputTokens: 150,
            hasSubagents: false,
          },
        },
      ],
      runs: [
        {
          id: RunId.make("run-1"),
          ordinal: 1,
          providerInstanceId: claude,
          modelSelection: selection,
          status: "completed",
          startedAt: "2026-10-30T14:20:00.000Z",
          contextHandoffId: null,
        },
      ],
      attempts: [{ id: "attempt-1", runId: RunId.make("run-1") }],
    } as unknown as ThreadStructure;

    expect(composerTurnMetrics(current, claude, selection.model)).toMatchObject({
      context: 80,
      contextUsedTokens: 800,
      contextLimitTokens: 1000,
      activeImageCount: null,
      activeImageBytes: null,
      compactionAdvice: null,
      cache: 81,
      speed: 30,
      streamed: false,
    });
    expect(composerTurnMetrics(current, codex, "gpt-5.4")).toMatchObject({
      context: null,
      contextUsedTokens: null,
      contextLimitTokens: null,
      activeImageCount: null,
      activeImageBytes: null,
      compactionAdvice: null,
      cache: null,
      speed: null,
      streamed: false,
    });
  });
});
