// oxlint-disable effecttsgo/node-builtin-import -- Hot-reloading policy config uses sync stat/read with mtime caching.

/**
 * Hot-reloading config loader for `<stateDir>/context-policy.json` (aux models, context/rollover limits, Bark, traffic monitor).
 * Consumed by `AuxModelRouter.ts`, `ThreadTranslation.ts`, `TrafficMonitorService.ts`, `BarkNotificationService.ts`, and `orchestration-v2/*`.
 * Deep-merges partial overrides onto `DEFAULT_CONTEXT_POLICY` with `mtimeMs` caching and numeric bounds clamping; falls back silently on errors.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type AuxModelProfile = "decision" | "vision" | "translation";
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

const MB = 1024 * 1024;
const words = (s: string): ReadonlyArray<string> => s.split(" ");
const DEFAULT_DECISION_MODELS = words(
  "deepseek-v4.1-flash-1017 qwen3.8-max qwen3.8-flash gpt-6.2-sol gpt-6.1-sol gpt-6-sol gpt-5.6-sol gpt-6-luna",
);

export const DEFAULT_CONTEXT_POLICY = {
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
      translation: words(
        "deepseek-v4.1-flash-1017 qwen3.8-flash qwen3.8-max gpt-6-luna gpt-5.6-sol gpt-6-sol gpt-6.1-sol gpt-6.2-sol",
      ),
    },
    thinkingModels: words("deepseek-v4.1-flash-1017 qwen3.8-max qwen3.8-flash"),
    headers: DEFAULT_CLAUDE_CODE_HEADERS,
  },
  context: {
    defaultLimitTokens: 300_000,
    hardAutoCompactTokens: 300_000,
    tokenWarn: 200_000,
    tokenDanger: 250_000,
    imageCountWarn: 12,
    imageCountDanger: 25,
    imageBytesWarn: 2 * MB,
    imageBytesDanger: 4 * MB,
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
      shortIdleMinImageBytes: 2 * MB,
      immediateMinImages: 25,
      immediateMinImageBytes: 4 * MB,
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
      events: { completed: true, approval: true, userInput: true, failed: true },
    },
  },
  traffic: {
    enabled: true,
    mihomoSocketPath: "",
    mihomoUrl: "",
    mihomoSecret: "",
    pollIntervalMs: 2_000,
    meteredProxies: ["USB"] as ReadonlyArray<string>,
    hourlyBudgetBytes: 50 * MB,
    dailyBudgetBytes: 200 * MB,
    domainSpikeBytes: 30 * MB,
    idleCircuitBreakerCount: 3,
    idleCircuitBreakerWindowMs: 180_000,
    alertCooldownMs: 1_800_000,
    retentionDays: 14,
  },
};

export type ContextPolicyConfig = typeof DEFAULT_CONTEXT_POLICY;
export type AuxModelPolicy = ContextPolicyConfig["auxModel"];
export type ContextThresholdsPolicy = ContextPolicyConfig["context"];
export type ContextEvaluationPolicy = ContextThresholdsPolicy["evaluation"];
export type ContextRolloverPolicy = ContextPolicyConfig["rollover"];
export type NotificationsPolicy = ContextPolicyConfig["notifications"];
export type BarkNotificationPolicy = NotificationsPolicy["bark"];
export type BarkNotificationEventsPolicy = BarkNotificationPolicy["events"];
export type TrafficMonitorPolicy = ContextPolicyConfig["traffic"];

const NUM_RULES: Record<string, readonly [min: number, max?: number, isInt?: boolean]> =
  Object.fromEntries(
    (
      [
        ["retryDelayMs", 200],
        ["perRequestTimeoutMs", 2_000],
        ["totalTimeoutMs streamTotalTimeoutMs", 5_000],
        [
          "streamIdleTimeoutMs streamFirstTextTimeoutMs tokenWarn tokenDanger summaryTimeoutMs",
          1_000,
        ],
        ["defaultLimitTokens hardAutoCompactTokens", 10_000],
        [
          "imageCountWarn imageCountDanger longIdleMinutes shortIdleMinImages immediateMinImages longIdleMinImages",
          1,
        ],
        ["imageBytesWarn imageBytesDanger", 1024],
        ["minConfidenceAutoCompact", 0, 1],
        ["hourlyBudgetBytes dailyBudgetBytes domainSpikeBytes", MB],
        [
          "afterCompactions hotRollbackFormalTurns idleCircuitBreakerCount retentionDays",
          1,
          Infinity,
          true,
        ],
        ["maxRetainedRetiredCores", 0, Infinity, true],
        ["summaryMaxChars", 8, 60, true],
        ["pollIntervalMs", 1_000, Infinity, true],
        ["idleCircuitBreakerWindowMs", 10_000, Infinity, true],
        ["alertCooldownMs", 60_000, Infinity, true],
      ] as const
    ).flatMap(([ks, ...rule]) => ks.split(" ").map((k) => [k, rule] as const)),
  );

// Empty strings only clear fields whose default is ""; non-empty arrays replace defaults; `headers` lowercases and overlays keys.
function mergePolicyValue(raw: unknown, def: unknown, key = ""): unknown {
  if (typeof def === "boolean") return typeof raw === "boolean" ? raw : def;
  if (typeof def === "string") {
    if (typeof raw !== "string") return def;
    const t = raw.trim();
    return def === "" ? t : t || def;
  }
  if (typeof def === "number") {
    const [min, max = Infinity, isInt = false] = NUM_RULES[key] ?? [0];
    const base =
      typeof raw === "number" && Number.isFinite(raw) && raw >= min ? Math.min(max, raw) : def;
    return isInt ? Math.max(min, Math.min(max, Math.floor(base))) : base;
  }
  if (Array.isArray(def)) {
    if (!Array.isArray(raw)) return def;
    const cleaned = raw
      .filter((e): e is string => typeof e === "string" && !!e.trim())
      .map((e) => e.trim());
    return cleaned.length ? cleaned : def;
  }
  const src =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  if (key === "headers") {
    const merged: Record<string, string> = { ...(def as Record<string, string>) };
    for (const [k, v] of Object.entries(src))
      if (typeof v === "string" && v.trim()) merged[k.toLowerCase()] = v.trim();
    return merged;
  }
  return Object.fromEntries(
    Object.entries(def as Record<string, unknown>).map(([k, v]) => [
      k,
      mergePolicyValue(src[k], v, k),
    ]),
  );
}

const policyCache = new Map<string, readonly [mtimeMs: number, policy: ContextPolicyConfig]>();
const policyPath = (stateDir: string) => NodePath.join(stateDir, CONTEXT_POLICY_FILENAME);

// Cached by `(filePath, mtimeMs)` so callers can poll policy on every request/tick without re-parsing unchanged JSON.
export function readContextPolicySync(stateDir: string | undefined): ContextPolicyConfig {
  if (!stateDir) return DEFAULT_CONTEXT_POLICY;
  const file = policyPath(stateDir);
  try {
    const { mtimeMs } = NodeFS.statSync(file);
    const cached = policyCache.get(file);
    if (cached?.[0] === mtimeMs) return cached[1];
    const policy = mergePolicyValue(
      JSON.parse(NodeFS.readFileSync(file, "utf8")),
      DEFAULT_CONTEXT_POLICY,
    ) as ContextPolicyConfig;
    policyCache.set(file, [mtimeMs, policy]);
    return policy;
  } catch {
    return DEFAULT_CONTEXT_POLICY;
  }
}

export function hasContextPolicyFile(stateDir: string | undefined): boolean {
  try {
    return Boolean(stateDir && NodeFS.existsSync(policyPath(stateDir)));
  } catch {
    return false;
  }
}
