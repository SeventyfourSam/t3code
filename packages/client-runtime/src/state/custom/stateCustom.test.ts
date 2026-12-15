import * as C from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import * as CM from "../composerMetrics.ts";
import type { EnvironmentProject, ThreadStructure } from "../models.ts";
import { applyOrchestrationV2ProjectionEvent } from "../orchestrationV2Projection.ts";
import { v2Now, v2Project, v2Projection, v2ThreadId } from "../orchestrationV2TestFixtures.ts";
import { buildSidebarHierarchy } from "../sidebarHierarchy.ts";

describe("composerQuotaMetrics", () => {
  it("tracks five-hour and weekly reset timestamps and formats them in local time", () => {
    const id = C.ProviderInstanceId.make("claudeAgent");
    const [r5, r7] = ["2026-12-02T15:30:00.000Z", "2026-12-09T04:05:00.000Z"];
    const windows = [
      ["five_hour", "5h", 30, 300, r5],
      ["weekly", "7d", 60, 10080, r7],
    ].map(([wid, label, usedPercent, windowDurationMins, resetsAt]) => ({
      id: wid,
      kind: wid,
      label,
      usedPercent,
      windowDurationMins,
      resetsAt,
    }));
    const provider = {
      instanceId: id,
      driver: C.ProviderDriverKind.make("claudeAgent"),
      auth: {},
      usageLimits: { unavailable: false, windows },
    } as unknown as C.ServerProvider;
    const m = CM.composerQuotaMetrics(
      id,
      "claude-sonnet-4-5",
      [provider],
      [],
      Date.parse("2026-12-02T12:00:00.000Z"),
    );
    expect(m).toEqual({
      fiveHour: 70,
      weekly: 40,
      fiveHourResetsAt: Date.parse(r5),
      weeklyResetsAt: Date.parse(r7),
    });
    const d = DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(r5), DateTime.zoneMakeLocal()));
    const pad = (n: number) => String(n).padStart(2, "0");
    expect(CM.formatQuotaResetTime(m.fiveHourResetsAt)).toBe(
      `${pad(d.month)}/${pad(d.day)} ${pad(d.hour)}:${pad(d.minute)}`,
    );
    expect(CM.formatQuotaResetTime(null)).toBeNull();
  });
});

describe("formatComposerContextRange", () => {
  it("formats used tokens and auto-compact/context ceiling cleanly", () => {
    for (const pair of "0=0 950=950 1200=1.2K 102900=102.9K 300000=300K 999960=1M 1048576=1.05M".split(
      " ",
    )) {
      const [n, out] = pair.split("=");
      expect(CM.formatComposerTokenCount(Number(n))).toBe(out);
    }
    expect(CM.formatComposerContextRange(102_900, 300_000)).toBe("102.9K / 300K");
    expect(CM.formatComposerContextRange(102_900, 1_048_576)).toBe("102.9K / 1.05M");
    expect(CM.formatComposerContextRange(102_900, null)).toBe("102.9K");
    expect(CM.formatComposerContextRange(null, 300_000)).toBeNull();
    expect(CM.formatComposerMetric("context", 123_400)).toBe("123.4K");
    expect(CM.formatComposerMetric("context", null)).toBe("–");
    expect(CM.formatComposerByteSize(2_621_440)).toBe("2.5 MB");
    expect(CM.formatComposerByteSize(512_000)).toBe("500 KB");
  });
});

describe("resolveComposerMetricTone", () => {
  const base = {
    ...CM.composerTurnMetrics(null, null, null),
    contextUsedTokens: 100_000,
    activeImageCount: 0,
    activeImageBytes: 0,
    cache: 98,
    speed: 75,
    fiveHour: 60,
    weekly: 60,
  };
  const tone = (m: CM.ComposerMetric, patch: Record<string, unknown> = {}) =>
    CM.resolveComposerMetricTone(m, { ...base, ...patch });

  it("applies token, image, and compaction advice tiers for context", () => {
    expect(tone("context")).toBe("normal");
    const cases =
      "contextUsedTokens:200000:warning contextUsedTokens:250000:danger activeImageCount:12:warning activeImageCount:25:danger activeImageBytes:2097152:warning";
    for (const row of cases.split(" ")) {
      const [k, v, out] = row.split(":");
      expect(tone("context", { [k!]: Number(v) })).toBe(out);
    }
    expect(
      tone("context", {
        compactionAdvice: {
          decision: "suggest_compact",
          reason: "Stage complete",
          updatedAt: "2026-12-03T12:00:00.000Z",
        },
      }),
    ).toBe("suggest");
  });

  it("applies warning/danger thresholds for cache, speed, and quotas", () => {
    const cases =
      "cache:95:normal cache:94.9:warning cache:89.9:danger speed:50:normal speed:49.5:warning speed:29.9:danger fiveHour:30:normal fiveHour:29:warning fiveHour:9:danger weekly:25:warning weekly:5:danger";
    for (const row of cases.split(" ")) {
      const [m, v, out] = row.split(":");
      expect(tone(m as CM.ComposerMetric, { [m!]: Number(v) })).toBe(out);
    }
  });
});

describe("composerTurnMetrics (custom)", () => {
  it("averages native output over the completed turn and clears readings on a provider switch", () => {
    const claude = C.ProviderInstanceId.make("claudeAgent");
    const codex = C.ProviderInstanceId.make("codex");
    const at = "2026-10-30T14:23:02.000Z";
    const start = DateTime.makeUnsafe(at);
    const ptId = C.ProviderThreadId.make("provider-thread-current");
    const sel = { instanceId: claude, model: "claude-opus-4-6" };
    const runId = C.RunId.make("run-1");
    const current = {
      ...v2Projection,
      thread: {
        ...v2Projection.thread,
        providerInstanceId: claude,
        modelSelection: sel,
        activeProviderThreadId: ptId,
      },
      providerThreads: [{ id: ptId, providerInstanceId: claude, contextUsage: null }],
      providerTurns: [
        {
          providerThreadId: ptId,
          runAttemptId: "a1",
          status: "completed",
          startedAt: start,
          completedAt: DateTime.add(start, { seconds: 5 }),
          tokenUsage: { usedTokens: 800, maxTokens: 1000, updatedAt: at },
          turnTokenUsage: {
            usageStatus: "complete",
            inputTokens: 500,
            cachedInputTokens: 405,
            outputTokens: 150,
          },
        },
      ],
      runs: [{ id: runId, modelSelection: sel, status: "completed" }],
      attempts: [{ id: "a1", runId }],
    } as unknown as ThreadStructure;
    const empty = CM.composerTurnMetrics(null, null, null);
    expect(CM.composerTurnMetrics(current, claude, sel.model)).toEqual({
      ...empty,
      context: 80,
      contextUsedTokens: 800,
      contextLimitTokens: 1000,
      cache: 81,
      speed: 30,
    });
    expect(CM.composerTurnMetrics(current, codex, "gpt-5.4")).toEqual(empty);
  });
});

describe("provider-thread.updated (custom)", () => {
  it("does not let archived, closed, or pruned retired cores reclaim activeProviderThreadId and preserves rollover metadata", () => {
    const activeId = C.ProviderThreadId.make("provider-thread-active");
    const retiredId = C.ProviderThreadId.make("provider-thread-retired");
    const applyPt = (state: typeof v2Projection | null, id: string, ptId: string, patch = {}) =>
      applyOrchestrationV2ProjectionEvent(state, {
        id,
        type: "provider-thread.updated",
        threadId: v2ThreadId,
        occurredAt: v2Now,
        payload: {
          id: C.ProviderThreadId.make(ptId),
          appThreadId: v2ThreadId,
          ownerNodeId: null,
          providerSessionId: null,
          nativeThreadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          ...patch,
        },
      } as C.OrchestrationV2DomainEvent);
    let s: typeof v2Projection | null = v2Projection;
    for (const [ev, id, patch] of [
      ["ev-1", activeId, { pendingRollover: true }],
      [
        "ev-2",
        retiredId,
        { status: "archived", nativeHistoryPrunedAt: v2Now, freedNativeBytes: 1024 },
      ],
      ["ev-3", "provider-thread-closed", { status: "closed" }],
    ] as const) {
      s = applyPt(s, ev, id, patch);
      expect(s?.thread.activeProviderThreadId).toBe(activeId);
    }
    expect(
      applyPt(s, "ev-4", activeId)?.providerThreads.find((pt) => pt.id === activeId)
        ?.pendingRollover,
    ).toBe(true);
  });
});
describe("buildSidebarHierarchy (custom)", () => {
  it("keeps directory activity within its environment and follows new replies", () => {
    const [local, remote] = [C.EnvironmentId.make("environment"), C.EnvironmentId.make("remote")];
    const mk = (id: string, workspaceRoot: string, env = local): EnvironmentProject => ({
      ...v2Project,
      environmentId: env,
      id: C.ProjectId.make(id),
      title: id,
      workspaceRoot,
    });
    const [app, copy, tools] = [
      mk("app", "/work/app"),
      mk("app", "/work/app", remote),
      mk("tools", "/work/tools"),
    ];
    const order = (reply: number) =>
      buildSidebarHierarchy({
        environments: new Map([
          [remote, "A server"],
          [local, "Z desktop"],
        ]),
        localEnvironmentId: local,
        projects: [copy, tools, app],
        entries: (
          [
            [copy, "remote work", 50],
            [tools, "tools work", 30],
            [app, "older chat", reply],
            [app, "newer chat", 20],
          ] as const
        ).map(([p, key, activity]) => ({
          environmentId: p.environmentId,
          projectId: p.id,
          key,
          activity,
          value: key,
        })),
      }).map(
        (e) =>
          `${e.id}:${e.folders.map((f) => `${f.project.id}(${f.entries.map((r) => r.value).join(",")})`).join("|")}`,
      );
    expect(order(10)).toEqual([
      "environment:tools(tools work)|app(newer chat,older chat)",
      "remote:app(remote work)",
    ]);
    expect(order(40)[0]).toBe("environment:app(older chat,newer chat)|tools(tools work)");
  });
});
