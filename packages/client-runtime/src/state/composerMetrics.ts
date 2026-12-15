/**
 * Pure selectors, threshold evaluation, and formatters for the composer telemetry strip (context,
 * cache hit rate, token speed, and 5h/7d quotas). Consumed by web
 * `components/chat/custom/ComposerMetrics.tsx` and mobile `features/threads/custom/ComposerMetrics.tsx`.
 */
import { EnvironmentId } from "@t3tools/contracts";
import type * as C from "@t3tools/contracts";
import * as UL from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";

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

export const DEFAULT_COMPOSER_METRIC_THRESHOLDS: C.ContextMetricThresholds = {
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

type Num = number | null;
const EMPTY_TURN_METRICS = {
  context: null as Num,
  contextUsedTokens: null as Num,
  contextLimitTokens: null as Num,
  activeImageCount: null as Num,
  activeImageBytes: null as Num,
  compactionAdvice: null as C.ContextCompactionAdvice | null,
  thresholds: DEFAULT_COMPOSER_METRIC_THRESHOLDS,
  cache: null as Num,
  speed: null as Num,
  streamed: false,
};
const CARD_ENV = EnvironmentId.make("thread-details");
const pos = (n?: Num) => (n != null && n > 0 ? n : null);

// Returns empty metrics when the active thread or latest turn was rolled back or belongs to a
// different instance/model; clamps effective context limit to `min(maxTokens, configuredLimit)`
// and prefers streamed `outputTokensPerSecond` over end-to-end turn wall-clock throughput.
export function composerTurnMetrics(
  projection: ThreadStructure | null | undefined,
  instanceId: C.ProviderInstanceId | null,
  model: string | null,
) {
  if (!projection || !instanceId) return EMPTY_TURN_METRICS;
  const { thread: th } = projection;
  const pt = projection.providerThreads.find((i) => i.id === th.activeProviderThreadId);
  if (
    !pt ||
    pt.providerInstanceId !== instanceId ||
    th.modelSelection.instanceId !== instanceId ||
    (model !== null && th.modelSelection.model !== model)
  ) {
    return EMPTY_TURN_METRICS;
  }
  const turns = projection.providerTurns.filter((t) => t.providerThreadId === pt.id);
  const selected = (t: (typeof turns)[number] | null | undefined) => {
    if (!t) return true;
    const a = projection.attempts.find((i) => i.id === t.runAttemptId);
    const run = a && projection.runs.find((i) => i.id === a.runId);
    return run
      ? run.status !== "rolled_back" && (model === null || run.modelSelection.model === model)
      : !model || !t.model || t.model === model;
  };
  const live = latestProviderTurnTokenUsage(turns, projection, pt);
  if (!selected(turns.at(-1)) || !selected(live && turns.findLast((t) => t.tokenUsage === live))) {
    return EMPTY_TURN_METRICS;
  }
  const ctx = deriveLatestContextWindowSnapshot(projection.visibleTurnItems, live, pt);
  const turn = turns.findLast((t) => t.status === "completed" && !t.turnTokenUsage?.localCommand);
  const usage = turn && selected(turn) ? turn.turnTokenUsage : undefined;
  const ms =
    turn?.startedAt && turn.completedAt
      ? turn.completedAt.epochMilliseconds - turn.startedAt.epochMilliseconds
      : 0;
  const [input, cached] =
    ctx?.lastInputTokens != null
      ? [ctx.lastInputTokens, ctx.lastCachedInputTokens]
      : ctx?.inputTokens != null
        ? [ctx.inputTokens, ctx.cachedInputTokens]
        : [usage?.inputTokens, usage?.cachedInputTokens];
  const thresholds = ctx?.metricThresholds ?? DEFAULT_COMPOSER_METRIC_THRESHOLDS;
  const used = ctx?.usedTokens ?? null;
  const cfg =
    pos(ctx?.effectiveLimitTokens) ??
    pos(ctx?.autoCompactThreshold) ??
    thresholds.defaultLimitTokens;
  const limit = used === null ? null : Math.min(pos(ctx?.maxTokens) ?? Infinity, cfg);
  const rate = live?.outputTokensPerSecond;
  return {
    context:
      used != null && limit ? Math.min(100, (used / limit) * 100) : (ctx?.usedPercentage ?? null),
    contextUsedTokens: used,
    contextLimitTokens: limit,
    activeImageCount: ctx?.activeImageCount ?? null,
    activeImageBytes: ctx?.activeImageBytes ?? null,
    compactionAdvice: ctx?.compactionAdvice ?? null,
    thresholds,
    cache: input && input > 0 && cached != null && cached <= input ? (100 * cached) / input : null,
    streamed: rate != null,
    speed:
      rate ??
      (usage?.outputTokens != null && usage.usageStatus === "complete" && ms > 0
        ? (1000 * usage.outputTokens) / ms
        : null),
  };
}

const matchesQuota = (w: C.ServerProviderUsageWindow, model: string | null, now: number) =>
  !(w.resetsAt && Date.parse(w.resetsAt) <= now) &&
  (!w.modelIds || (!!model && w.modelIds.includes(model))) &&
  (!w.providerIds || (!!model && w.providerIds.includes(model.split("/")[0]!))) &&
  (!w.id.startsWith("seven_day_") ||
    (!!model &&
      model
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .includes(w.id.slice(10))));

function hubPoolWindows(
  provider: C.ServerProvider,
  model: string | null,
  providers: ReadonlyArray<C.ServerProvider>,
  hubs: C.UsageLimitSourceSnapshots,
  now: number,
) {
  const routes = UL.hubRoutes(hubs, provider.driver, model);
  const routed = hubs.map((s) => ({ ...s, accounts: s.accounts.filter(routes) }));
  const readable = routed
    .flatMap((s) => s.accounts)
    .filter((a) => limitsNotice(a.usageLimits) === null);
  if (readable.length === 0) return [];
  const signedIn = providers.filter((p) =>
    readable.some(
      (a) =>
        a.driver === p.driver &&
        a.workspaceId === p.auth.workspaceId &&
        a.email !== undefined &&
        a.email.toLowerCase() === p.auth.email?.toLowerCase(),
    ),
  );
  const cfg = {
    entry: { target: { label: "" } },
    serverConfig: { providers: signedIn, usageLimitSources: routed },
  };
  return UL.collectLimitPools(UL.collectLimitAccounts(new Map([[CARD_ENV, cfg]])), now).flatMap(
    UL.displayLimitWindows,
  );
}

// Falls back from per-instance limits to shared hub pool windows when own limits carry a notice,
// overlays HTTP quota sources, and picks the lowest remaining percentage (tie-breaking on latest
// reset timestamp) so the strip reflects the tightest binding 5h/7d quota.
export function composerQuotaMetrics(
  instanceId: C.ProviderInstanceId | null,
  model: string | null,
  providers: ReadonlyArray<C.ServerProvider>,
  sources: C.UsageLimitSourceSnapshots,
  now: number,
) {
  const provider = providers.find((p) => p.instanceId === instanceId);
  const isAg = provider?.driver === "antigravity";
  const res = {
    fiveHour: null as Num,
    weekly: null as Num,
    fiveHourResetsAt: null as Num,
    weeklyResetsAt: null as Num,
  };
  const include = (w: C.ServerProviderUsageWindow, rem: number, resetsAt?: Num) => {
    if (!matchesQuota(w, model, now) || (isAg && !UL.matchesAntigravityQuota(w.id, model))) return;
    const is5h =
      w.windowDurationMins === 300 || (w.windowDurationMins == null && w.id === "five_hour");
    const is7d =
      w.windowDurationMins === 10080 || (w.windowDurationMins == null && w.kind === "weekly");
    if (!is5h && !is7d) return;
    const [k, rk] = is5h
      ? (["fiveHour", "fiveHourResetsAt"] as const)
      : (["weekly", "weeklyResetsAt"] as const);
    const raw = resetsAt !== undefined ? resetsAt : w.resetsAt ? Date.parse(w.resetsAt) : null;
    const at = raw !== null && Number.isFinite(raw) ? raw : null;
    const cur = res[k];
    if (cur === null || rem < cur) {
      res[k] = rem;
      res[rk] = at;
    } else if (rem === cur && at !== null && (res[rk] === null || at > res[rk])) {
      res[rk] = at;
    }
  };
  const own = provider
    ? (UL.collectProviderUsageLimits(
        provider.instanceId,
        providers,
        sources,
        now,
        model,
      )?.accounts.find((a) => a.instanceId === provider.instanceId)?.limits ?? provider.usageLimits)
    : undefined;
  if (provider && own) {
    const hubs = limitsNotice(own) !== null ? UL.instanceHubs(provider, sources) : [];
    const pools = hubs.length > 0 ? hubPoolWindows(provider, model, providers, hubs, now) : [];
    if (pools.length > 0) {
      for (const p of pools) {
        if (p.members[0] && p.members.every(({ window: w }) => matchesQuota(w, model, now))) {
          include(p.members[0].window, p.remainingPercent, p.resets[0]?.at ?? null);
        }
      }
    } else if (!own.unavailable) {
      for (const w of own.windows) include(w, UL.remainingPercent(w));
    }
  }
  for (const s of sources) {
    if (instanceId === null || s.kind !== "http") continue;
    for (const a of s.quotaAccounts ?? []) {
      if (a.providerInstanceId === instanceId) {
        for (const w of a.windows) include(w, UL.remainingPercent(w));
      }
    }
  }
  return res;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
export function formatQuotaResetTime(at?: Num): string | null {
  if (at == null || !Number.isFinite(at)) return null;
  const d = DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(at), DateTime.zoneMakeLocal()));
  return `${pad2(d.month)}/${pad2(d.day)} ${pad2(d.hour)}:${pad2(d.minute)}`;
}
const ok = (n?: Num): n is number => n != null && Number.isFinite(n) && n >= 0;
export function formatComposerTokenCount(tokens?: Num): string | null {
  if (!ok(tokens)) return null;
  if (tokens < 1_000) return `${Math.round(tokens)}`;
  const k = tokens / 1_000;
  return Number(k.toFixed(1)) < 1_000
    ? `${k.toFixed(1).replace(/\.0$/, "")}K`
    : `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}
export function formatComposerContextRange(usedTokens?: Num, limitTokens?: Num): string | null {
  const used = formatComposerTokenCount(usedTokens);
  if (used === null) return null;
  const limit = limitTokens && limitTokens > 0 ? formatComposerTokenCount(limitTokens) : null;
  return limit ? `${used} / ${limit}` : used;
}
export const formatComposerByteSize = (b?: Num): string | null =>
  !ok(b)
    ? null
    : b >= 1048576
      ? `${(b / 1048576).toFixed(1)} MB`
      : b >= 1024
        ? `${Math.round(b / 1024)} KB`
        : `${Math.round(b)} B`;
// Explicit server `compactionAdvice` overrides numeric thresholds with `"suggest"`; for non-context
// metrics lower values are worse (cache, speed, quota), whereas context warns on high usage/images.
export function resolveComposerMetricTone(
  metric: ComposerMetric,
  m: Omit<ReturnType<typeof composerTurnMetrics>, "context" | "contextLimitTokens" | "streamed"> & {
    readonly fiveHour: Num;
    readonly weekly: Num;
  },
): ComposerMetricTone {
  const t = m.thresholds;
  if (metric !== "context") {
    const v = m[metric];
    const [w, d] =
      metric === "cache"
        ? [t.cacheWarn, t.cacheDanger]
        : metric === "speed"
          ? [t.speedWarn, t.speedDanger]
          : [t.quotaWarn, t.quotaDanger];
    return v === null ? "normal" : v < d ? "danger" : v < w ? "warning" : "normal";
  }
  if (m.compactionAdvice !== null) return "suggest";
  const hit = (tok: number, cnt: number, b: number) =>
    (m.contextUsedTokens ?? -1) >= tok ||
    (m.activeImageCount ?? 0) >= cnt ||
    (m.activeImageBytes ?? 0) >= b;
  return hit(t.tokenDanger, t.imageCountDanger, t.imageBytesDanger)
    ? "danger"
    : hit(t.tokenWarn, t.imageCountWarn, t.imageBytesWarn)
      ? "warning"
      : "normal";
}
export function formatComposerMetric(metric: ComposerMetric, value: Num) {
  if (metric === "context") return formatComposerTokenCount(value) ?? "–";
  const n =
    value === null
      ? "–"
      : metric === "speed" && value < 10
        ? value.toFixed(1)
        : `${Math.round(value)}`;
  if (metric === "speed") return `${n} tok/s`;
  return `${metric === "fiveHour" ? "5h " : metric === "weekly" ? "7d " : ""}${n}${value === null ? "" : "%"}`;
}
