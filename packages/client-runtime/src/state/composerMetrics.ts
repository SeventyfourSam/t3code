import type {
  ContextCompactionAdvice,
  ContextMetricThresholds,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { matchesAntigravityQuota, remainingPercent } from "@t3tools/shared/usageLimits";
import { msg } from "gt-i18n";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";
import { resolveThreadDetailsLimits, resolveThreadHttpQuotas } from "./threadLimits.ts";

export const composerMetricLabels = {
  context: msg("Context window used"),
  cache: msg("Input cache hit rate"),
  speed: msg("Model output speed (tokens/s)"),
  fiveHour: msg("Five-hour quota remaining"),
  weekly: msg("Weekly quota remaining"),
};

export type ComposerMetric = keyof typeof composerMetricLabels;
export const composerMetricOrder = ["context", "cache", "speed", "fiveHour", "weekly"] as const;
export type ComposerMetricTone = "normal" | "warning" | "danger" | "suggest";

export const DEFAULT_COMPOSER_METRIC_THRESHOLDS: ContextMetricThresholds = {
  defaultLimitTokens: 300_000,
  tokenWarn: 200_000,
  tokenDanger: 250_000,
  imageCountWarn: 12,
  imageCountDanger: 25,
  imageBytesWarn: 2 * 1024 * 1024,
  imageBytesDanger: 4 * 1024 * 1024,
  cacheWarn: 95,
  cacheDanger: 90,
  speedWarn: 50,
  speedDanger: 30,
  quotaWarn: 30,
  quotaDanger: 10,
};

export function composerTurnMetrics(
  projection: ThreadStructure | null | undefined,
  instanceId: ProviderInstanceId | null,
  model: string | null,
) {
  const empty = {
    context: null as number | null,
    contextUsedTokens: null as number | null,
    contextLimitTokens: null as number | null,
    activeImageCount: null as number | null,
    activeImageBytes: null as number | null,
    compactionAdvice: null as ContextCompactionAdvice | null,
    thresholds: DEFAULT_COMPOSER_METRIC_THRESHOLDS,
    cache: null as number | null,
    speed: null as number | null,
    streamed: false,
  };
  if (!projection || !instanceId) return empty;
  const thread = projection.providerThreads.find(
    (item) => item.id === projection.thread.activeProviderThreadId,
  );
  if (
    !thread ||
    thread.providerInstanceId !== instanceId ||
    projection.thread.modelSelection.instanceId !== instanceId
  )
    return empty;
  if (model !== null && projection.thread.modelSelection.model !== model) return empty;
  const turns = projection.providerTurns.filter((turn) => turn.providerThreadId === thread.id);
  const latestTurn = turns.at(-1);
  function selectedTurn(turn: typeof latestTurn) {
    if (!turn) return false;
    const attempt = projection?.attempts.find((item) => item.id === turn.runAttemptId);
    const run = attempt && projection?.runs.find((item) => item.id === attempt.runId);
    if (run)
      return run.status !== "rolled_back" && (model === null || run.modelSelection.model === model);
    return !model || !turn.model || turn.model === model;
  }
  if (latestTurn && !selectedTurn(latestTurn)) return empty;
  const live = latestProviderTurnTokenUsage(turns, projection, thread);
  const reportingTurn = live && turns.findLast((turn) => turn.tokenUsage === live);
  if (reportingTurn && !selectedTurn(reportingTurn)) return empty;
  const context = deriveLatestContextWindowSnapshot(projection.visibleTurnItems, live, thread);
  const turn = turns.findLast(
    (item) => item.status === "completed" && !item.turnTokenUsage?.localCommand,
  );
  const streamRate = live?.outputTokensPerSecond;
  const usage = selectedTurn(turn) ? turn?.turnTokenUsage : undefined;
  const duration =
    turn?.startedAt && turn.completedAt
      ? turn.completedAt.epochMilliseconds - turn.startedAt.epochMilliseconds
      : 0;
  const input = context?.lastInputTokens ?? context?.inputTokens ?? usage?.inputTokens;
  const cached =
    context?.lastInputTokens != null
      ? context.lastCachedInputTokens
      : context?.inputTokens != null
        ? context.cachedInputTokens
        : usage?.cachedInputTokens;
  const thresholds = context?.metricThresholds ?? DEFAULT_COMPOSER_METRIC_THRESHOLDS;
  const contextUsedTokens = context?.usedTokens ?? null;
  const configuredLimit =
    (context?.effectiveLimitTokens != null && context.effectiveLimitTokens > 0
      ? context.effectiveLimitTokens
      : null) ??
    (context?.autoCompactThreshold != null && context.autoCompactThreshold > 0
      ? context.autoCompactThreshold
      : null) ??
    thresholds.defaultLimitTokens;
  const contextLimitTokens =
    contextUsedTokens !== null
      ? context?.maxTokens != null && context.maxTokens > 0
        ? Math.min(context.maxTokens, configuredLimit)
        : configuredLimit
      : null;
  const contextPct =
    contextUsedTokens != null && contextLimitTokens != null && contextLimitTokens > 0
      ? Math.min(100, (contextUsedTokens / contextLimitTokens) * 100)
      : (context?.usedPercentage ?? null);
  return {
    context: contextPct,
    contextUsedTokens,
    contextLimitTokens,
    activeImageCount: context?.activeImageCount ?? null,
    activeImageBytes: context?.activeImageBytes ?? null,
    compactionAdvice: context?.compactionAdvice ?? null,
    thresholds,
    cache:
      input != null && input > 0 && cached != null && cached <= input
        ? (100 * cached) / input
        : null,
    streamed: streamRate != null,
    speed:
      streamRate ??
      (usage?.outputTokens != null && usage.usageStatus === "complete" && duration > 0
        ? (1000 * usage.outputTokens) / duration
        : null),
  };
}

function matchesQuota(window: ServerProviderUsageWindow, model: string | null, now: number) {
  if (window.resetsAt && Date.parse(window.resetsAt) <= now) return false;
  if (window.modelIds && (!model || !window.modelIds.includes(model))) return false;
  if (window.providerIds && (!model || !window.providerIds.includes(model.split("/")[0]!)))
    return false;
  if (window.id.startsWith("seven_day_")) {
    return (
      !!model &&
      model
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .includes(window.id.slice("seven_day_".length))
    );
  }
  return true;
}

export function composerQuotaMetrics(
  instanceId: ProviderInstanceId | null,
  model: string | null,
  providers: ReadonlyArray<ServerProvider>,
  sources: UsageLimitSourceSnapshots,
  now: number,
) {
  const resolved = resolveThreadDetailsLimits(instanceId, model, providers, sources, now);
  const isAntigravity =
    providers.find((provider) => provider.instanceId === instanceId)?.driver === "antigravity";
  const windows =
    resolved?.kind === "instance" && !resolved.limits.unavailable ? resolved.limits.windows : [];
  const http = resolveThreadHttpQuotas(instanceId, sources);
  const result: {
    fiveHour: number | null;
    weekly: number | null;
    fiveHourResetsAt: number | null;
    weeklyResetsAt: number | null;
  } = {
    fiveHour: null,
    weekly: null,
    fiveHourResetsAt: null,
    weeklyResetsAt: null,
  };
  function include(
    window: ServerProviderUsageWindow,
    remaining: number,
    resetsAtOverride?: number | null,
  ) {
    if (!matchesQuota(window, model, now)) return;
    if (isAntigravity && !matchesAntigravityQuota(window.id, model)) return;
    const parsedReset =
      resetsAtOverride !== undefined
        ? resetsAtOverride
        : window.resetsAt
          ? Date.parse(window.resetsAt)
          : null;
    const resetAt = parsedReset !== null && Number.isFinite(parsedReset) ? parsedReset : null;
    function update(key: "fiveHour" | "weekly", resetKey: "fiveHourResetsAt" | "weeklyResetsAt") {
      const current = result[key];
      if (current === null || remaining < current) {
        result[key] = remaining;
        result[resetKey] = resetAt;
      } else if (
        remaining === current &&
        resetAt !== null &&
        (result[resetKey] === null || resetAt > result[resetKey])
      ) {
        result[resetKey] = resetAt;
      }
    }
    if (
      window.windowDurationMins === 300 ||
      (window.windowDurationMins == null && window.id === "five_hour")
    ) {
      update("fiveHour", "fiveHourResetsAt");
    } else if (
      window.windowDurationMins === 10080 ||
      (window.windowDurationMins == null && window.kind === "weekly")
    ) {
      update("weekly", "weeklyResetsAt");
    }
  }
  for (const window of windows) include(window, remainingPercent(window));
  for (const { window } of http) include(window, remainingPercent(window));
  if (resolved?.kind === "pool") {
    for (const pool of resolved.windows) {
      const first = pool.members[0];
      if (first && pool.members.every(({ window }) => matchesQuota(window, model, now))) {
        include(first.window, pool.remainingPercent, pool.resets[0]?.at ?? null);
      }
    }
  }
  return result;
}

const quotaResetTimeFormatter = new Intl.DateTimeFormat("en-US", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function formatQuotaResetTime(resetsAt: number | null | undefined): string | null {
  if (resetsAt == null || !Number.isFinite(resetsAt)) return null;
  const parts = quotaResetTimeFormatter.formatToParts(resetsAt);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return `${part("month")}/${part("day")} ${part("hour")}:${part("minute")}`;
}

export function formatComposerTokenCount(tokens: number | null | undefined): string | null {
  if (tokens == null || !Number.isFinite(tokens) || tokens < 0) return null;
  if (tokens < 1_000) return Math.round(tokens).toString();
  const thousands = tokens / 1_000;
  if (Number(thousands.toFixed(1)) < 1_000) {
    return `${thousands.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

export function formatComposerContextRange(
  usedTokens: number | null | undefined,
  limitTokens: number | null | undefined,
): string | null {
  const used = formatComposerTokenCount(usedTokens);
  if (used === null) return null;
  const limit =
    limitTokens != null && Number.isFinite(limitTokens) && limitTokens > 0
      ? formatComposerTokenCount(limitTokens)
      : null;
  return limit !== null ? `${used} / ${limit}` : used;
}

export function formatComposerByteSize(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

export function resolveComposerMetricTone(
  metric: ComposerMetric,
  metrics: {
    readonly contextUsedTokens: number | null;
    readonly activeImageCount: number | null;
    readonly activeImageBytes: number | null;
    readonly compactionAdvice: ContextCompactionAdvice | null;
    readonly thresholds: ContextMetricThresholds;
    readonly cache: number | null;
    readonly speed: number | null;
    readonly fiveHour: number | null;
    readonly weekly: number | null;
  },
): ComposerMetricTone {
  const t = metrics.thresholds;
  if (metric === "context") {
    if (metrics.compactionAdvice !== null) return "suggest";
    const tokens = metrics.contextUsedTokens;
    const imgCount = metrics.activeImageCount ?? 0;
    const imgBytes = metrics.activeImageBytes ?? 0;
    if (
      (tokens !== null && tokens >= t.tokenDanger) ||
      imgCount >= t.imageCountDanger ||
      imgBytes >= t.imageBytesDanger
    ) {
      return "danger";
    }
    if (
      (tokens !== null && tokens >= t.tokenWarn) ||
      imgCount >= t.imageCountWarn ||
      imgBytes >= t.imageBytesWarn
    ) {
      return "warning";
    }
    return "normal";
  }
  if (metric === "cache") {
    if (metrics.cache === null) return "normal";
    if (metrics.cache < t.cacheDanger) return "danger";
    if (metrics.cache < t.cacheWarn) return "warning";
    return "normal";
  }
  if (metric === "speed") {
    if (metrics.speed === null) return "normal";
    if (metrics.speed < t.speedDanger) return "danger";
    if (metrics.speed < t.speedWarn) return "warning";
    return "normal";
  }
  const quota = metric === "fiveHour" ? metrics.fiveHour : metrics.weekly;
  if (quota === null) return "normal";
  if (quota < t.quotaDanger) return "danger";
  if (quota < t.quotaWarn) return "warning";
  return "normal";
}

export function formatComposerMetric(metric: ComposerMetric, value: number | null) {
  if (metric === "context") {
    return formatComposerTokenCount(value) ?? "–";
  }
  const number =
    value === null
      ? "–"
      : metric === "speed" && value < 10
        ? value.toFixed(1)
        : Math.round(value).toString();
  if (metric === "speed") return number + " tok/s";
  const prefix = metric === "fiveHour" ? "5h " : metric === "weekly" ? "7d " : "";
  return prefix + number + (value === null ? "" : "%");
}
