import { describe, expect, it } from "@effect/vitest";

import {
  MihomoDeltaTracker,
  isT3RelatedProcess,
  normalizeProcessName,
} from "./MihomoTrafficCollector.ts";
import { TrafficStore } from "./TrafficStore.ts";
import { parseAuxDiagnosisJson, shouldTriggerDailyBudgetReview } from "./TrafficMonitorService.ts";

describe("MihomoTrafficCollector", () => {
  it("normalizes process names and identifies T3-related processes", () => {
    expect(normalizeProcessName("agy.exe")).toBe("agy.exe");
    expect(normalizeProcessName("", "C:\\Users\\momo\\bin\\claude.exe")).toBe("claude.exe");
    expect(isT3RelatedProcess("agy.exe")).toBe(true);
    expect(isT3RelatedProcess("claude.exe")).toBe(true);
    expect(isT3RelatedProcess("T3 Code (Beta).exe")).toBe(true);
    expect(isT3RelatedProcess("chrome.exe")).toBe(false);
  });

  it("seeds initial connections without spiking and emits exact per-id deltas on subsequent polls", () => {
    const tracker = new MihomoDeltaTracker();
    const t0 = 1_700_000_000_000;

    // Poll 1: existing long-lived connection should only seed, emitting 0 deltas.
    const first = tracker.ingest(
      {
        connections: [
          {
            id: "c1",
            upload: 100_000,
            download: 500_000,
            chains: ["US-Node", "USB"],
            metadata: { process: "agy.exe", host: "daily-cloudcode-pa.googleapis.com" },
          },
        ],
      },
      { nowMs: t0, isIdle: false, meteredProxies: ["USB"] },
    );
    expect(first.activeConnections).toBe(1);
    expect(first.deltas).toHaveLength(0);

    // Poll 2: c1 grows by 1KB/4KB, c2 is a new external Chrome connection on USB, c3 is external Chrome on DIRECT (ignored).
    const second = tracker.ingest(
      {
        connections: [
          {
            id: "c1",
            upload: 101_000,
            download: 504_000,
            chains: ["US-Node", "USB"],
            metadata: { process: "agy.exe", host: "daily-cloudcode-pa.googleapis.com" },
          },
          {
            id: "c2",
            upload: 2_000,
            download: 8_000,
            chains: ["USB"],
            metadata: { process: "chrome.exe", host: "example.com" },
          },
          {
            id: "c3",
            upload: 5_000,
            download: 9_000,
            chains: ["DIRECT"],
            metadata: { process: "chrome.exe", host: "local.test" },
          },
          {
            id: "c4",
            upload: 300,
            download: 700,
            chains: ["US"],
            metadata: { process: "agy.exe", host: "lh3.googleusercontent.com" },
          },
        ],
      },
      { nowMs: t0 + 2_000, isIdle: true, meteredProxies: ["USB"] },
    );

    expect(second.activeConnections).toBe(4);
    expect(second.deltas).toHaveLength(3);

    const agyUsb = second.deltas.find((d) => d.host === "daily-cloudcode-pa.googleapis.com");
    expect(agyUsb).toMatchObject({
      process: "agy.exe",
      proxy: "USB",
      isT3: true,
      isMetered: true,
      isIdle: true,
      uploadBytes: 1_000,
      downloadBytes: 4_000,
      connections: 0,
    });

    const chromeUsb = second.deltas.find((d) => d.host === "example.com");
    expect(chromeUsb).toMatchObject({
      process: "chrome.exe",
      proxy: "USB",
      isT3: false,
      isMetered: true,
      uploadBytes: 2_000,
      downloadBytes: 8_000,
      connections: 1,
    });

    const agyUs = second.deltas.find((d) => d.host === "lh3.googleusercontent.com");
    expect(agyUs).toMatchObject({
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
      const baseMs = 1_700_000_040_000; // aligned to minute
      const minuteMs = Math.floor(baseMs / 60_000) * 60_000;

      store.recordTrafficDeltas([
        {
          minuteMs,
          process: "agy.exe",
          host: "daily-cloudcode-pa.googleapis.com",
          proxy: "USB",
          isT3: true,
          isMetered: true,
          isIdle: false,
          uploadBytes: 10_000,
          downloadBytes: 40_000,
          connections: 2,
        },
        {
          minuteMs,
          process: "chrome.exe",
          host: "cdn.example.com",
          proxy: "USB",
          isT3: false,
          isMetered: true,
          isIdle: true,
          uploadBytes: 1_000,
          downloadBytes: 9_000,
          connections: 1,
        },
      ]);

      store.recordColdStart({
        at: minuteMs + 1_000,
        provider: "antigravity",
        reason: "quota_renew",
        threadId: null,
        isIdle: true,
        whitelisted: true,
        durationMs: 1200,
        detail: "token refresh",
      });
      store.recordColdStart({
        at: minuteMs + 2_000,
        provider: "antigravity",
        reason: "history_sync",
        threadId: "thread-1",
        isIdle: true,
        whitelisted: false,
        durationMs: 800,
        detail: "native-1",
      });

      const kpis = store.queryWindowKpis(minuteMs - 60_000, minuteMs + 60_000);
      expect(kpis.meteredBytes).toBe(60_000);
      expect(kpis.t3ActiveBytes).toBe(50_000);
      expect(kpis.externalMeteredBytes).toBe(10_000);
      expect(kpis.coldStartCount).toBe(2);
      expect(kpis.idleViolationCount).toBe(1);

      expect(store.queryIdleViolationsForThread("thread-1", minuteMs - 60_000)).toBe(1);

      const domains = store.queryTopDomains(minuteMs - 60_000, minuteMs + 60_000, 10);
      expect(domains[0]?.host).toBe("daily-cloudcode-pa.googleapis.com");
      expect(domains[0]?.totalBytes).toBe(50_000);

      const processes = store.queryTopProcesses(minuteMs - 60_000, minuteMs + 60_000, 10);
      expect(processes[0]?.process).toBe("agy.exe");

      const alert = store.recordAlert({
        createdAt: minuteMs + 3_000,
        kind: "idle_violation",
        severity: "critical",
        title: "Idle violation",
        summary: "Detected idle history_sync",
        rootCause: "watcher loop",
        advice: ["Check thread-1"],
        shouldNotify: true,
        notifiedAt: null,
        model: "deepseek-v4.1-flash-1017",
      });
      expect(store.countOpenAlerts()).toBe(1);
      expect(store.acknowledgeAlerts(alert.id, minuteMs + 4_000)).toBe(1);
      expect(store.countOpenAlerts()).toBe(0);

      const latestAlert = store.recordAlert({
        createdAt: minuteMs + 5_000,
        kind: "manual_diagnosis",
        severity: "info",
        title: "All clear",
        summary: "Latest snapshot is clean",
        rootCause: "",
        advice: [],
        shouldNotify: false,
        notifiedAt: null,
        model: "deepseek-v4.1-flash-1017",
      });
      expect(store.queryRecentAlerts(10).map((entry) => entry.id)).toEqual([latestAlert.id]);
      expect(store.countOpenAlerts()).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe("parseAuxDiagnosisJson", () => {
  it("parses fenced JSON responses from 58597", () => {
    const parsed = parseAuxDiagnosisJson(
      '```json\n{"shouldNotify": true, "severity": "warn", "title": "USB 偏高", "summary": "外部进程占比较高", "rootCause": "chrome.exe 走了 USB", "advice": ["调整分流规则"], "barkSummary": "Chrome 占用过多 USB 流量"}\n```',
      { title: "fallback", summary: "fallback", severity: "info" },
    );
    expect(parsed.shouldNotify).toBe(true);
    expect(parsed.severity).toBe("warn");
    expect(parsed.title).toBe("USB 偏高");
    expect(parsed.advice).toEqual(["调整分流规则"]);
    expect(parsed.barkSummary).toBe("Chrome 占用过多 USB 流量");
  });

  it("falls back safely on non-JSON output without notifying", () => {
    const parsed = parseAuxDiagnosisJson("not json at all", {
      title: "fallback title",
      summary: "fallback summary",
      severity: "info",
    });
    expect(parsed.shouldNotify).toBe(false);
    expect(parsed.title).toBe("fallback title");
    expect(parsed.summary).toBe("fallback summary");
  });
});

describe("shouldTriggerDailyBudgetReview", () => {
  const MB = 1024 * 1024;

  it("suppresses stale 24h daily budget re-alerts when the last hour is quiet", () => {
    expect(
      shouldTriggerDailyBudgetReview({
        dailyMeteredBytes: 1200 * MB,
        dailyBudgetBytes: 200 * MB,
        recentHourMeteredBytes: 0.5 * MB,
        hourlyBudgetBytes: 50 * MB,
      }),
    ).toBe(false);
  });

  it("triggers daily budget review when both 24h budget is exceeded and recent hour is active", () => {
    expect(
      shouldTriggerDailyBudgetReview({
        dailyMeteredBytes: 250 * MB,
        dailyBudgetBytes: 200 * MB,
        recentHourMeteredBytes: 12 * MB,
        hourlyBudgetBytes: 50 * MB,
      }),
    ).toBe(true);
  });

  it("does not trigger when 24h metered bytes are still below daily budget", () => {
    expect(
      shouldTriggerDailyBudgetReview({
        dailyMeteredBytes: 150 * MB,
        dailyBudgetBytes: 200 * MB,
        recentHourMeteredBytes: 30 * MB,
        hourlyBudgetBytes: 50 * MB,
      }),
    ).toBe(false);
  });
});
