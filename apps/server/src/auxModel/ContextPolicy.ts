// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hot-reloading policy config uses sync stat/read with mtime caching.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves policy path relative to server stateDir.
import * as NodePath from "node:path";

export type AuxModelProfile = "decision" | "vision" | "translation";

export interface AuxModelPolicy {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly retryDelayMs: number;
  readonly perRequestTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly streamFirstTextTimeoutMs: number;
  readonly streamTotalTimeoutMs: number;
  readonly profiles: {
    readonly decision: ReadonlyArray<string>;
    readonly vision: ReadonlyArray<string>;
    readonly translation: ReadonlyArray<string>;
  };
  readonly thinkingModels: ReadonlyArray<string>;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ContextEvaluationPolicy {
  readonly enabled: boolean;
  readonly minConfidenceAutoCompact: number;
  readonly cooldownMinutes: number;
  readonly shortIdleMinutes: number;
  readonly longIdleMinutes: number;
  readonly shortIdleMinTokens: number;
  readonly shortIdleMinImages: number;
  readonly shortIdleMinImageBytes: number;
  readonly immediateMinImages: number;
  readonly immediateMinImageBytes: number;
  readonly longIdleMinTokens: number;
  readonly longIdleMinImages: number;
}

export interface ContextThresholdsPolicy {
  readonly defaultLimitTokens: number;
  readonly hardAutoCompactTokens: number;
  readonly tokenWarn: number;
  readonly tokenDanger: number;
  readonly imageCountWarn: number;
  readonly imageCountDanger: number;
  readonly imageBytesWarn: number;
  readonly imageBytesDanger: number;
  readonly cacheWarn: number;
  readonly cacheDanger: number;
  readonly speedWarn: number;
  readonly speedDanger: number;
  readonly quotaWarn: number;
  readonly quotaDanger: number;
  readonly evaluation: ContextEvaluationPolicy;
}

export interface ContextRolloverPolicy {
  readonly enabled: boolean;
  readonly afterCompactions: number;
  readonly hotRollbackFormalTurns: number;
  readonly maxRetainedRetiredCores: number;
  readonly pruneWorkItemsOutsideHotZone: boolean;
  readonly keepPlanItems: boolean;
}

export interface BarkNotificationEventsPolicy {
  readonly completed: boolean;
  readonly approval: boolean;
  readonly userInput: boolean;
  readonly failed: boolean;
}

export interface BarkNotificationPolicy {
  readonly enabled: boolean;
  readonly url: string;
  readonly group: string;
  readonly useAuxSummary: boolean;
  readonly summaryMaxChars: number;
  readonly summaryTimeoutMs: number;
  readonly events: BarkNotificationEventsPolicy;
}

export interface NotificationsPolicy {
  readonly bark: BarkNotificationPolicy;
}

export interface TrafficMonitorPolicy {
  readonly enabled: boolean;
  readonly mihomoSocketPath: string;
  readonly mihomoUrl: string;
  readonly mihomoSecret: string;
  readonly pollIntervalMs: number;
  readonly meteredProxies: ReadonlyArray<string>;
  readonly hourlyBudgetBytes: number;
  readonly dailyBudgetBytes: number;
  readonly domainSpikeBytes: number;
  readonly idleCircuitBreakerCount: number;
  readonly idleCircuitBreakerWindowMs: number;
  readonly alertCooldownMs: number;
  readonly retentionDays: number;
}

export interface ContextPolicyConfig {
  readonly auxModel: AuxModelPolicy;
  readonly context: ContextThresholdsPolicy;
  readonly rollover: ContextRolloverPolicy;
  readonly notifications: NotificationsPolicy;
  readonly traffic: TrafficMonitorPolicy;
}

export const CONTEXT_POLICY_FILENAME = "context-policy.json";

export const DEFAULT_CLAUDE_CODE_HEADERS: Readonly<Record<string, string>> = {
  accept: "application/json",
  "accept-encoding": "gzip, deflate, br, zstd",
  "content-type": "application/json",
  "user-agent": "claude-cli/2.1.328 (external, sdk-cli)",
  "x-app": "cli",
  "anthropic-version": "2023-06-01",
  "anthropic-beta":
    "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,thinking-token-count-2026-05-13,effort-2025-11-24",
  "x-stainless-arch": "x64",
  "x-stainless-lang": "js",
  "x-stainless-os": "Linux",
  "x-stainless-package-version": "0.128.0",
  "x-stainless-runtime": "node",
  "x-stainless-runtime-version": "v26.12.1",
  "x-stainless-timeout": "600",
};

const DEFAULT_DECISION_MODELS = [
  "deepseek-v4.1-flash-1017",
  "qwen3.8-max",
  "qwen3.8-flash",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-5.6-sol",
  "gpt-6-luna",
] as const;

export const DEFAULT_CONTEXT_POLICY: ContextPolicyConfig = {
  auxModel: {
    endpoint: "http://127.0.0.1:58597/v1/anthropic/v1/messages",
    apiKey: "devix-local",
    retryDelayMs: 1_000,
    perRequestTimeoutMs: 20_000,
    totalTimeoutMs: 35_000,
    streamIdleTimeoutMs: 20_000,
    streamFirstTextTimeoutMs: 25_000,
    streamTotalTimeoutMs: 120_000,
    profiles: {
      decision: DEFAULT_DECISION_MODELS,
      vision: DEFAULT_DECISION_MODELS,
      translation: [
        "deepseek-v4.1-flash-1017",
        "qwen3.8-flash",
        "qwen3.8-max",
        "gpt-6-luna",
        "gpt-5.6-sol",
        "gpt-6-sol",
        "gpt-6.1-sol",
        "gpt-6.2-sol",
      ],
    },
    thinkingModels: ["deepseek-v4.1-flash-1017", "qwen3.8-max", "qwen3.8-flash"],
    headers: DEFAULT_CLAUDE_CODE_HEADERS,
  },
  context: {
    defaultLimitTokens: 300_000,
    hardAutoCompactTokens: 300_000,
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
    evaluation: {
      enabled: true,
      minConfidenceAutoCompact: 0.85,
      cooldownMinutes: 10,
      shortIdleMinutes: 5,
      longIdleMinutes: 30,
      shortIdleMinTokens: 150_000,
      shortIdleMinImages: 12,
      shortIdleMinImageBytes: 2 * 1024 * 1024,
      immediateMinImages: 25,
      immediateMinImageBytes: 4 * 1024 * 1024,
      longIdleMinTokens: 150_000,
      longIdleMinImages: 10,
    },
  },
  rollover: {
    enabled: true,
    afterCompactions: 1,
    hotRollbackFormalTurns: 5,
    maxRetainedRetiredCores: 5,
    pruneWorkItemsOutsideHotZone: true,
    keepPlanItems: true,
  },
  notifications: {
    bark: {
      enabled: false,
      url: "",
      group: "T3 Code",
      useAuxSummary: true,
      summaryMaxChars: 20,
      summaryTimeoutMs: 6_000,
      events: {
        completed: true,
        approval: true,
        userInput: true,
        failed: true,
      },
    },
  },
  traffic: {
    enabled: true,
    mihomoSocketPath: "",
    mihomoUrl: "",
    mihomoSecret: "",
    pollIntervalMs: 2_000,
    meteredProxies: ["USB"],
    hourlyBudgetBytes: 50 * 1024 * 1024,
    dailyBudgetBytes: 200 * 1024 * 1024,
    domainSpikeBytes: 30 * 1024 * 1024,
    idleCircuitBreakerCount: 3,
    idleCircuitBreakerWindowMs: 3 * 60 * 1_000,
    alertCooldownMs: 30 * 60 * 1_000,
    retentionDays: 14,
  },
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function asOptionalString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function asNumber(value: unknown, fallback: number, min = 0, max = Infinity): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min
    ? Math.min(max, value)
    : fallback;
}

function asInt(value: unknown, fallback: number, min = 0, max = Infinity): number {
  return Math.max(min, Math.min(max, Math.floor(asNumber(value, fallback, min))));
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asStringArray(value: unknown, fallback: ReadonlyArray<string>): ReadonlyArray<string> {
  if (!Array.isArray(value)) return fallback;
  const cleaned = value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
  return cleaned.length > 0 ? cleaned : fallback;
}

function asHeadersMap(
  value: unknown,
  fallback: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const merged: Record<string, string> = { ...fallback };
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        merged[key.toLowerCase()] = entry.trim();
      }
    }
  }
  return merged;
}

function normalizeContextPolicy(raw: unknown): ContextPolicyConfig {
  const root = asRecord(raw);
  const aux = asRecord(root.auxModel);
  const profiles = asRecord(aux.profiles);
  const ctx = asRecord(root.context);
  const ev = asRecord(ctx.evaluation);
  const ro = asRecord(root.rollover);
  const bark = asRecord(asRecord(root.notifications).bark);
  const barkEv = asRecord(bark.events);
  const tr = asRecord(root.traffic);
  const { auxModel: dAux, context: dCtx, rollover: dRo, traffic: dTr } = DEFAULT_CONTEXT_POLICY;
  const dEv = dCtx.evaluation;
  const dBark = DEFAULT_CONTEXT_POLICY.notifications.bark;
  const dBarkEv = dBark.events;

  return {
    auxModel: {
      endpoint: asString(aux.endpoint, dAux.endpoint),
      apiKey: asString(aux.apiKey, dAux.apiKey),
      retryDelayMs: asNumber(aux.retryDelayMs, dAux.retryDelayMs, 200),
      perRequestTimeoutMs: asNumber(aux.perRequestTimeoutMs, dAux.perRequestTimeoutMs, 2_000),
      totalTimeoutMs: asNumber(aux.totalTimeoutMs, dAux.totalTimeoutMs, 5_000),
      streamIdleTimeoutMs: asNumber(aux.streamIdleTimeoutMs, dAux.streamIdleTimeoutMs, 1_000),
      streamFirstTextTimeoutMs: asNumber(
        aux.streamFirstTextTimeoutMs,
        dAux.streamFirstTextTimeoutMs,
        1_000,
      ),
      streamTotalTimeoutMs: asNumber(aux.streamTotalTimeoutMs, dAux.streamTotalTimeoutMs, 5_000),
      profiles: {
        decision: asStringArray(profiles.decision, dAux.profiles.decision),
        vision: asStringArray(profiles.vision, dAux.profiles.vision),
        translation: asStringArray(profiles.translation, dAux.profiles.translation),
      },
      thinkingModels: asStringArray(aux.thinkingModels, dAux.thinkingModels),
      headers: asHeadersMap(aux.headers, dAux.headers),
    },
    context: {
      defaultLimitTokens: asNumber(ctx.defaultLimitTokens, dCtx.defaultLimitTokens, 10_000),
      hardAutoCompactTokens: asNumber(
        ctx.hardAutoCompactTokens,
        dCtx.hardAutoCompactTokens,
        10_000,
      ),
      tokenWarn: asNumber(ctx.tokenWarn, dCtx.tokenWarn, 1_000),
      tokenDanger: asNumber(ctx.tokenDanger, dCtx.tokenDanger, 1_000),
      imageCountWarn: asNumber(ctx.imageCountWarn, dCtx.imageCountWarn, 1),
      imageCountDanger: asNumber(ctx.imageCountDanger, dCtx.imageCountDanger, 1),
      imageBytesWarn: asNumber(ctx.imageBytesWarn, dCtx.imageBytesWarn, 1024),
      imageBytesDanger: asNumber(ctx.imageBytesDanger, dCtx.imageBytesDanger, 1024),
      cacheWarn: asNumber(ctx.cacheWarn, dCtx.cacheWarn, 0),
      cacheDanger: asNumber(ctx.cacheDanger, dCtx.cacheDanger, 0),
      speedWarn: asNumber(ctx.speedWarn, dCtx.speedWarn, 0),
      speedDanger: asNumber(ctx.speedDanger, dCtx.speedDanger, 0),
      quotaWarn: asNumber(ctx.quotaWarn, dCtx.quotaWarn, 0),
      quotaDanger: asNumber(ctx.quotaDanger, dCtx.quotaDanger, 0),
      evaluation: {
        enabled: asBoolean(ev.enabled, dEv.enabled),
        minConfidenceAutoCompact: asNumber(
          ev.minConfidenceAutoCompact,
          dEv.minConfidenceAutoCompact,
          0,
          1,
        ),
        cooldownMinutes: asNumber(ev.cooldownMinutes, dEv.cooldownMinutes, 0),
        shortIdleMinutes: asNumber(ev.shortIdleMinutes, dEv.shortIdleMinutes, 0),
        longIdleMinutes: asNumber(ev.longIdleMinutes, dEv.longIdleMinutes, 1),
        shortIdleMinTokens: asNumber(ev.shortIdleMinTokens, dEv.shortIdleMinTokens, 0),
        shortIdleMinImages: asNumber(ev.shortIdleMinImages, dEv.shortIdleMinImages, 1),
        shortIdleMinImageBytes: asNumber(ev.shortIdleMinImageBytes, dEv.shortIdleMinImageBytes, 0),
        immediateMinImages: asNumber(ev.immediateMinImages, dEv.immediateMinImages, 1),
        immediateMinImageBytes: asNumber(ev.immediateMinImageBytes, dEv.immediateMinImageBytes, 0),
        longIdleMinTokens: asNumber(ev.longIdleMinTokens, dEv.longIdleMinTokens, 0),
        longIdleMinImages: asNumber(ev.longIdleMinImages, dEv.longIdleMinImages, 1),
      },
    },
    rollover: {
      enabled: asBoolean(ro.enabled, dRo.enabled),
      afterCompactions: asInt(ro.afterCompactions, dRo.afterCompactions, 1),
      hotRollbackFormalTurns: asInt(ro.hotRollbackFormalTurns, dRo.hotRollbackFormalTurns, 1),
      maxRetainedRetiredCores: asInt(ro.maxRetainedRetiredCores, dRo.maxRetainedRetiredCores, 0),
      pruneWorkItemsOutsideHotZone: asBoolean(
        ro.pruneWorkItemsOutsideHotZone,
        dRo.pruneWorkItemsOutsideHotZone,
      ),
      keepPlanItems: asBoolean(ro.keepPlanItems, dRo.keepPlanItems),
    },
    notifications: {
      bark: {
        enabled: asBoolean(bark.enabled, dBark.enabled),
        url: asOptionalString(bark.url, dBark.url),
        group: asString(bark.group, dBark.group),
        useAuxSummary: asBoolean(bark.useAuxSummary, dBark.useAuxSummary),
        summaryMaxChars: asInt(bark.summaryMaxChars, dBark.summaryMaxChars, 8, 60),
        summaryTimeoutMs: asNumber(bark.summaryTimeoutMs, dBark.summaryTimeoutMs, 1_000),
        events: {
          completed: asBoolean(barkEv.completed, dBarkEv.completed),
          approval: asBoolean(barkEv.approval, dBarkEv.approval),
          userInput: asBoolean(barkEv.userInput, dBarkEv.userInput),
          failed: asBoolean(barkEv.failed, dBarkEv.failed),
        },
      },
    },
    traffic: {
      enabled: asBoolean(tr.enabled, dTr.enabled),
      mihomoSocketPath: asOptionalString(tr.mihomoSocketPath, dTr.mihomoSocketPath),
      mihomoUrl: asOptionalString(tr.mihomoUrl, dTr.mihomoUrl),
      mihomoSecret: asOptionalString(tr.mihomoSecret, dTr.mihomoSecret),
      pollIntervalMs: asInt(tr.pollIntervalMs, dTr.pollIntervalMs, 1_000),
      meteredProxies: asStringArray(tr.meteredProxies, dTr.meteredProxies),
      hourlyBudgetBytes: asNumber(tr.hourlyBudgetBytes, dTr.hourlyBudgetBytes, 1024 * 1024),
      dailyBudgetBytes: asNumber(tr.dailyBudgetBytes, dTr.dailyBudgetBytes, 1024 * 1024),
      domainSpikeBytes: asNumber(tr.domainSpikeBytes, dTr.domainSpikeBytes, 1024 * 1024),
      idleCircuitBreakerCount: asInt(tr.idleCircuitBreakerCount, dTr.idleCircuitBreakerCount, 1),
      idleCircuitBreakerWindowMs: asInt(
        tr.idleCircuitBreakerWindowMs,
        dTr.idleCircuitBreakerWindowMs,
        10_000,
      ),
      alertCooldownMs: asInt(tr.alertCooldownMs, dTr.alertCooldownMs, 60_000),
      retentionDays: asInt(tr.retentionDays, dTr.retentionDays, 1),
    },
  };
}

interface CacheEntry {
  readonly mtimeMs: number;
  readonly policy: ContextPolicyConfig;
}

const policyCache = new Map<string, CacheEntry>();

function contextPolicyPath(stateDir: string): string {
  return NodePath.join(stateDir, CONTEXT_POLICY_FILENAME);
}

/**
 * Hot-reloads `<stateDir>/context-policy.json` using mtime caching so edits take effect
 * immediately without rebuilding or restarting the server.
 */
export function readContextPolicySync(stateDir: string | undefined): ContextPolicyConfig {
  if (!stateDir) return DEFAULT_CONTEXT_POLICY;
  const filePath = contextPolicyPath(stateDir);
  try {
    const stat = NodeFS.statSync(filePath);
    const cached = policyCache.get(filePath);
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs) {
      return cached.policy;
    }
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    const policy = normalizeContextPolicy(parsed);
    policyCache.set(filePath, { mtimeMs: stat.mtimeMs, policy });
    return policy;
  } catch {
    return DEFAULT_CONTEXT_POLICY;
  }
}

export function hasContextPolicyFile(stateDir: string | undefined): boolean {
  if (!stateDir) return false;
  try {
    return NodeFS.existsSync(contextPolicyPath(stateDir));
  } catch {
    return false;
  }
}
