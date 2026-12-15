import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  composerQuotaMetrics,
  DEFAULT_COMPOSER_METRIC_THRESHOLDS,
  formatComposerByteSize,
  formatComposerContextRange,
  formatComposerMetric,
  formatComposerTokenCount,
  formatQuotaResetTime,
  resolveComposerMetricTone,
} from "../composerMetrics.ts";

describe("composerQuotaMetrics", () => {
  it("tracks five-hour and weekly reset timestamps and formats them in local time", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const fiveHourReset = "2026-12-02T15:30:00.000Z";
    const weeklyReset = "2026-12-09T04:05:00.000Z";
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        unavailable: false,
        windows: [
          {
            id: "five_hour",
            kind: "five_hour",
            label: "5h",
            usedPercent: 30,
            windowDurationMins: 300,
            resetsAt: fiveHourReset,
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "7d",
            usedPercent: 60,
            windowDurationMins: 10080,
            resetsAt: weeklyReset,
          },
        ],
      },
      auth: {},
    } as unknown as ServerProvider;

    const metrics = composerQuotaMetrics(
      instanceId,
      "claude-sonnet-4-5",
      [provider],
      [],
      Date.parse("2026-12-02T12:00:00.000Z"),
    );
    expect(metrics).toEqual({
      fiveHour: 70,
      weekly: 40,
      fiveHourResetsAt: Date.parse(fiveHourReset),
      weeklyResetsAt: Date.parse(weeklyReset),
    });

    const parts = new Intl.DateTimeFormat("en-US", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(Date.parse(fiveHourReset));
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((item) => item.type === type)?.value ?? "";
    const expected = `${part("month")}/${part("day")} ${part("hour")}:${part("minute")}`;
    expect(formatQuotaResetTime(metrics.fiveHourResetsAt)).toBe(expected);
    expect(formatQuotaResetTime(null)).toBeNull();
  });
});

describe("formatComposerContextRange", () => {
  it("formats used tokens and auto-compact/context ceiling cleanly", () => {
    expect(formatComposerTokenCount(0)).toBe("0");
    expect(formatComposerTokenCount(950)).toBe("950");
    expect(formatComposerTokenCount(1_200)).toBe("1.2K");
    expect(formatComposerTokenCount(102_900)).toBe("102.9K");
    expect(formatComposerTokenCount(300_000)).toBe("300K");
    expect(formatComposerTokenCount(999_960)).toBe("1M");
    expect(formatComposerTokenCount(1_048_576)).toBe("1.05M");
    expect(formatComposerContextRange(102_900, 300_000)).toBe("102.9K / 300K");
    expect(formatComposerContextRange(102_900, 1_048_576)).toBe("102.9K / 1.05M");
    expect(formatComposerContextRange(102_900, null)).toBe("102.9K");
    expect(formatComposerContextRange(null, 300_000)).toBeNull();
    expect(formatComposerMetric("context", 123_400)).toBe("123.4K");
    expect(formatComposerMetric("context", null)).toBe("–");
    expect(formatComposerByteSize(2_621_440)).toBe("2.5 MB");
    expect(formatComposerByteSize(512_000)).toBe("500 KB");
  });
});

describe("resolveComposerMetricTone", () => {
  const base = {
    contextUsedTokens: 100_000,
    activeImageCount: 0,
    activeImageBytes: 0,
    compactionAdvice: null,
    thresholds: DEFAULT_COMPOSER_METRIC_THRESHOLDS,
    cache: 98,
    speed: 75,
    fiveHour: 60,
    weekly: 60,
  };

  it("applies token, image, and compaction advice tiers for context", () => {
    expect(resolveComposerMetricTone("context", base)).toBe("normal");
    expect(resolveComposerMetricTone("context", { ...base, contextUsedTokens: 200_000 })).toBe(
      "warning",
    );
    expect(resolveComposerMetricTone("context", { ...base, contextUsedTokens: 250_000 })).toBe(
      "danger",
    );
    expect(resolveComposerMetricTone("context", { ...base, activeImageCount: 12 })).toBe("warning");
    expect(resolveComposerMetricTone("context", { ...base, activeImageCount: 25 })).toBe("danger");
    expect(
      resolveComposerMetricTone("context", { ...base, activeImageBytes: 2 * 1024 * 1024 }),
    ).toBe("warning");
    expect(
      resolveComposerMetricTone("context", {
        ...base,
        compactionAdvice: {
          decision: "suggest_compact",
          reason: "Stage complete",
          updatedAt: "2026-12-03T12:00:00.000Z",
        },
      }),
    ).toBe("suggest");
  });

  it("applies warning/danger thresholds for cache, speed, and quotas", () => {
    expect(resolveComposerMetricTone("cache", { ...base, cache: 95 })).toBe("normal");
    expect(resolveComposerMetricTone("cache", { ...base, cache: 94.9 })).toBe("warning");
    expect(resolveComposerMetricTone("cache", { ...base, cache: 89.9 })).toBe("danger");

    expect(resolveComposerMetricTone("speed", { ...base, speed: 50 })).toBe("normal");
    expect(resolveComposerMetricTone("speed", { ...base, speed: 49.5 })).toBe("warning");
    expect(resolveComposerMetricTone("speed", { ...base, speed: 29.9 })).toBe("danger");

    expect(resolveComposerMetricTone("fiveHour", { ...base, fiveHour: 30 })).toBe("normal");
    expect(resolveComposerMetricTone("fiveHour", { ...base, fiveHour: 29 })).toBe("warning");
    expect(resolveComposerMetricTone("fiveHour", { ...base, fiveHour: 9 })).toBe("danger");

    expect(resolveComposerMetricTone("weekly", { ...base, weekly: 25 })).toBe("warning");
    expect(resolveComposerMetricTone("weekly", { ...base, weekly: 5 })).toBe("danger");
  });
});
