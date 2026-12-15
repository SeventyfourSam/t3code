import { describe, expect, it } from "@effect/vitest";
import {
  MihomoDeltaTracker,
  isT3RelatedProcess,
  normalizeProcessName,
} from "./MihomoTrafficCollector.ts";
import { parseAuxDiagnosisJson, shouldTriggerDailyBudgetReview } from "./TrafficMonitorService.ts";
import { TrafficStore } from "./TrafficStore.ts";

const H1 = "daily-cloudcode-pa.googleapis.com";
const H2 = "lh3.googleusercontent.com";
const conn = (
  id: string,
  upload: number,
  download: number,
  host: string,
  process = "agy.exe",
  chains = ["USB"],
) => ({
  id,
  upload,
  download,
  chains,
  metadata: { process, host },
});

describe("MihomoTrafficCollector", () => {
  it("normalizes process names and identifies T3-related processes", () => {
    expect(normalizeProcessName("agy.exe")).toBe("agy.exe");
    expect(normalizeProcessName("", "C:\\Users\\momo\\bin\\claude.exe")).toBe("claude.exe");
    for (const [name, exp] of [
      ["agy.exe", true],
      ["claude.exe", true],
      ["T3 Code (Beta).exe", true],
      ["chrome.exe", false],
    ] as const)
      expect(isT3RelatedProcess(name)).toBe(exp);
  });

  it("seeds initial connections without spiking and emits exact per-id deltas on subsequent polls", () => {
    const tracker = new MihomoDeltaTracker();
    const t0 = 1_700_000_000_000;
    const first = tracker.ingest(
      { connections: [conn("c1", 100_000, 500_000, H1, "agy.exe", ["US-Node", "USB"])] },
      { nowMs: t0, isIdle: false, meteredProxies: ["USB"] },
    );
    expect([first.activeConnections, first.deltas.length]).toEqual([1, 0]);

    const second = tracker.ingest(
      {
        connections: [
          conn("c1", 101_000, 504_000, H1, "agy.exe", ["US-Node", "USB"]),
          conn("c2", 2_000, 8_000, "example.com", "chrome.exe"),
          conn("c3", 5_000, 9_000, "local.test", "chrome.exe", ["DIRECT"]),
          conn("c4", 300, 700, H2, "agy.exe", ["US"]),
        ],
      },
      { nowMs: t0 + 2_000, isIdle: true, meteredProxies: ["USB"] },
    );
    expect([second.activeConnections, second.deltas.length]).toEqual([4, 3]);
    expect(second.deltas.find((d) => d.host === H1)).toMatchObject({
      process: "agy.exe",
      proxy: "USB",
      isT3: true,
      isMetered: true,
      isIdle: true,
      uploadBytes: 1_000,
      downloadBytes: 4_000,
      connections: 0,
    });
    expect(second.deltas.find((d) => d.host === "example.com")).toMatchObject({
      process: "chrome.exe",
      proxy: "USB",
      isT3: false,
      isMetered: true,
      uploadBytes: 2_000,
      downloadBytes: 8_000,
      connections: 1,
    });
    expect(second.deltas.find((d) => d.host === H2)).toMatchObject({
      process: "agy.exe",
      proxy: "US",
      isT3: true,
      isMetered: false,
      uploadBytes: 300,
      downloadBytes: 700,
      connections: 1,
    });
  });
});

describe("TrafficStore", () => {
  it("aggregates KPIs, timeline, top domains/processes, cold starts, and alerts", () => {
    const store = new TrafficStore(":memory:");
    try {
      const m = Math.floor(1_700_000_040_000 / 60_000) * 60_000;
      const base = {
        minuteMs: m,
        process: "agy.exe",
        host: H1,
        proxy: "USB",
        isT3: true,
        isMetered: true,
        isIdle: false,
        uploadBytes: 10_000,
        downloadBytes: 40_000,
        connections: 2,
      };
      store.recordTrafficDeltas([
        base,
        {
          ...base,
          process: "chrome.exe",
          host: "cdn.example.com",
          isT3: false,
          isIdle: true,
          uploadBytes: 1_000,
          downloadBytes: 9_000,
          connections: 1,
        },
      ]);
      const baseCold = {
        at: m + 1_000,
        provider: "antigravity",
        reason: "quota_renew" as const,
        threadId: null as string | null,
        isIdle: true,
        whitelisted: true,
        durationMs: 1200,
        detail: "token refresh",
      };
      store.recordColdStart(baseCold);
      store.recordColdStart({
        ...baseCold,
        at: m + 2_000,
        reason: "history_sync",
        threadId: "thread-1",
        whitelisted: false,
        durationMs: 800,
        detail: "native-1",
      });

      expect(store.queryWindowKpis(m - 60_000, m + 60_000)).toMatchObject({
        meteredBytes: 60_000,
        t3ActiveBytes: 50_000,
        externalMeteredBytes: 10_000,
        coldStartCount: 2,
        idleViolationCount: 1,
      });
      expect(store.queryIdleViolationsForThread("thread-1", m - 60_000)).toBe(1);
      expect(store.queryTopDomains(m - 60_000, m + 60_000, 10)[0]).toMatchObject({
        host: H1,
        totalBytes: 50_000,
      });
      expect(store.queryTopProcesses(m - 60_000, m + 60_000, 10)[0]?.process).toBe("agy.exe");

      const baseAlert = {
        createdAt: m + 3_000,
        kind: "idle_violation" as const,
        severity: "critical" as const,
        title: "Idle violation",
        summary: "Detected idle history_sync",
        rootCause: "watcher loop",
        advice: ["Check thread-1"],
        shouldNotify: true,
        notifiedAt: null,
        model: "deepseek-v4.1-flash-1017",
      };
      const alert = store.recordAlert(baseAlert);
      expect(store.countOpenAlerts()).toBe(1);
      expect(store.acknowledgeAlerts(alert.id, m + 4_000)).toBe(1);
      expect(store.countOpenAlerts()).toBe(0);

      const latest = store.recordAlert({
        ...baseAlert,
        createdAt: m + 5_000,
        kind: "manual_diagnosis",
        severity: "info",
        title: "All clear",
        summary: "Latest snapshot is clean",
        rootCause: "",
        advice: [],
        shouldNotify: false,
      });
      expect(store.queryRecentAlerts(10).map((e) => e.id)).toEqual([latest.id]);
      expect(store.countOpenAlerts()).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe("parseAuxDiagnosisJson", () => {
  it("parses fenced JSON responses from 58597", () => {
    expect(
      parseAuxDiagnosisJson(
        '```json\n{"shouldNotify": true, "severity": "warn", "title": "USB 偏高", "summary": "外部进程占比较高", "rootCause": "chrome.exe 走了 USB", "advice": ["调整分流规则"], "barkSummary": "Chrome 占用过多 USB 流量"}\n```',
        { title: "fallback", summary: "fallback", severity: "info" },
      ),
    ).toMatchObject({
      shouldNotify: true,
      severity: "warn",
      title: "USB 偏高",
      advice: ["调整分流规则"],
      barkSummary: "Chrome 占用过多 USB 流量",
    });
  });

  it("falls back safely on non-JSON output without notifying", () => {
    expect(
      parseAuxDiagnosisJson("not json at all", {
        title: "fallback title",
        summary: "fallback summary",
        severity: "info",
      }),
    ).toMatchObject({
      shouldNotify: false,
      title: "fallback title",
      summary: "fallback summary",
    });
  });
});

describe("shouldTriggerDailyBudgetReview", () => {
  const MB = 1024 * 1024;
  const check = (dailyMb: number, recentMb: number) =>
    shouldTriggerDailyBudgetReview({
      dailyMeteredBytes: dailyMb * MB,
      dailyBudgetBytes: 200 * MB,
      recentHourMeteredBytes: recentMb * MB,
      hourlyBudgetBytes: 50 * MB,
    });
  it("suppresses stale 24h daily budget re-alerts when the last hour is quiet", () =>
    expect(check(1200, 0.5)).toBe(false));
  it("triggers daily budget review when both 24h budget is exceeded and recent hour is active", () =>
    expect(check(250, 12)).toBe(true));
  it("does not trigger when 24h metered bytes are still below daily budget", () =>
    expect(check(150, 30)).toBe(false));
});
