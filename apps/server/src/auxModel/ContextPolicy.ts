// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hot-reloading policy config uses sync stat/read with mtime caching.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves policy path relative to server stateDir.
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

const DEFAULT_DECISION_MODELS: ReadonlyArray<string> = [
  "deepseek-v4.1-flash-1017",
  "qwen3.8-max",
  "qwen3.8-flash",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-5.6-sol",
  "gpt-6-luna",
];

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
      translation: [
        "deepseek-v4.1-flash-1017",
        "qwen3.8-flash",
        "qwen3.8-max",
        "gpt-6-luna",
        "gpt-5.6-sol",
        "gpt-6-sol",
        "gpt-6.1-sol",
        "gpt-6.2-sol",
      ] as ReadonlyArray<string>,
    },
    thinkingModels: [
      "deepseek-v4.1-flash-1017",
      "qwen3.8-max",
      "qwen3.8-flash",
    ] as ReadonlyArray<string>,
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
    hourlyBudgetBytes: 50 * 1024 * 1024,
    dailyBudgetBytes: 200 * 1024 * 1024,
    domainSpikeBytes: 30 * 1024 * 1024,
    idleCircuitBreakerCount: 3,
    idleCircuitBreakerWindowMs: 3 * 60 * 1_000,
    alertCooldownMs: 30 * 60 * 1_000,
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

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, fb: string) => (typeof v === "string" && v.trim() ? v.trim() : fb);
const optStr = (v: unknown, fb: string) => (typeof v === "string" ? v.trim() : fb);
const num = (v: unknown, fb: number, min = 0, max = Infinity) =>
  typeof v === "number" && Number.isFinite(v) && v >= min ? Math.min(max, v) : fb;
const int = (v: unknown, fb: number, min = 0, max = Infinity) =>
  Math.max(min, Math.min(max, Math.floor(num(v, fb, min))));
const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
const strArr = (v: unknown, fb: ReadonlyArray<string>) => {
  if (!Array.isArray(v)) return fb;
  const cleaned = v
    .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
    .map((e) => e.trim());
  return cleaned.length > 0 ? cleaned : fb;
};
const headersMap = (v: unknown, fb: Readonly<Record<string, string>>) => {
  const merged: Record<string, string> = { ...fb };
  for (const [k, e] of Object.entries(rec(v))) {
    if (typeof e === "string" && e.trim()) merged[k.toLowerCase()] = e.trim();
  }
  return merged;
};

function normalizeContextPolicy(raw: unknown): ContextPolicyConfig {
  const root = rec(raw);
  const aux = rec(root.auxModel);
  const profiles = rec(aux.profiles);
  const ctx = rec(root.context);
  const ev = rec(ctx.evaluation);
  const ro = rec(root.rollover);
  const bark = rec(rec(root.notifications).bark);
  const barkEv = rec(bark.events);
  const tr = rec(root.traffic);
  const { auxModel: dAux, context: dCtx, rollover: dRo, traffic: dTr } = DEFAULT_CONTEXT_POLICY;
  const dEv = dCtx.evaluation;
  const dBark = DEFAULT_CONTEXT_POLICY.notifications.bark;
  const dBarkEv = dBark.events;

  return {
    auxModel: {
      endpoint: str(aux.endpoint, dAux.endpoint),
      apiKey: str(aux.apiKey, dAux.apiKey),
      retryDelayMs: num(aux.retryDelayMs, dAux.retryDelayMs, 200),
      perRequestTimeoutMs: num(aux.perRequestTimeoutMs, dAux.perRequestTimeoutMs, 2_000),
      totalTimeoutMs: num(aux.totalTimeoutMs, dAux.totalTimeoutMs, 5_000),
      streamIdleTimeoutMs: num(aux.streamIdleTimeoutMs, dAux.streamIdleTimeoutMs, 1_000),
      streamFirstTextTimeoutMs: num(
        aux.streamFirstTextTimeoutMs,
        dAux.streamFirstTextTimeoutMs,
        1_000,
      ),
      streamTotalTimeoutMs: num(aux.streamTotalTimeoutMs, dAux.streamTotalTimeoutMs, 5_000),
      profiles: {
        decision: strArr(profiles.decision, dAux.profiles.decision),
        vision: strArr(profiles.vision, dAux.profiles.vision),
        translation: strArr(profiles.translation, dAux.profiles.translation),
      },
      thinkingModels: strArr(aux.thinkingModels, dAux.thinkingModels),
      headers: headersMap(aux.headers, dAux.headers),
    },
    context: {
      defaultLimitTokens: num(ctx.defaultLimitTokens, dCtx.defaultLimitTokens, 10_000),
      hardAutoCompactTokens: num(ctx.hardAutoCompactTokens, dCtx.hardAutoCompactTokens, 10_000),
      tokenWarn: num(ctx.tokenWarn, dCtx.tokenWarn, 1_000),
      tokenDanger: num(ctx.tokenDanger, dCtx.tokenDanger, 1_000),
      imageCountWarn: num(ctx.imageCountWarn, dCtx.imageCountWarn, 1),
      imageCountDanger: num(ctx.imageCountDanger, dCtx.imageCountDanger, 1),
      imageBytesWarn: num(ctx.imageBytesWarn, dCtx.imageBytesWarn, 1024),
      imageBytesDanger: num(ctx.imageBytesDanger, dCtx.imageBytesDanger, 1024),
      cacheWarn: num(ctx.cacheWarn, dCtx.cacheWarn, 0),
      cacheDanger: num(ctx.cacheDanger, dCtx.cacheDanger, 0),
      speedWarn: num(ctx.speedWarn, dCtx.speedWarn, 0),
      speedDanger: num(ctx.speedDanger, dCtx.speedDanger, 0),
      quotaWarn: num(ctx.quotaWarn, dCtx.quotaWarn, 0),
      quotaDanger: num(ctx.quotaDanger, dCtx.quotaDanger, 0),
      evaluation: {
        enabled: bool(ev.enabled, dEv.enabled),
        minConfidenceAutoCompact: num(
          ev.minConfidenceAutoCompact,
          dEv.minConfidenceAutoCompact,
          0,
          1,
        ),
        cooldownMinutes: num(ev.cooldownMinutes, dEv.cooldownMinutes, 0),
        shortIdleMinutes: num(ev.shortIdleMinutes, dEv.shortIdleMinutes, 0),
        longIdleMinutes: num(ev.longIdleMinutes, dEv.longIdleMinutes, 1),
        shortIdleMinTokens: num(ev.shortIdleMinTokens, dEv.shortIdleMinTokens, 0),
        shortIdleMinImages: num(ev.shortIdleMinImages, dEv.shortIdleMinImages, 1),
        shortIdleMinImageBytes: num(ev.shortIdleMinImageBytes, dEv.shortIdleMinImageBytes, 0),
        immediateMinImages: num(ev.immediateMinImages, dEv.immediateMinImages, 1),
        immediateMinImageBytes: num(ev.immediateMinImageBytes, dEv.immediateMinImageBytes, 0),
        longIdleMinTokens: num(ev.longIdleMinTokens, dEv.longIdleMinTokens, 0),
        longIdleMinImages: num(ev.longIdleMinImages, dEv.longIdleMinImages, 1),
      },
    },
    rollover: {
      enabled: bool(ro.enabled, dRo.enabled),
      afterCompactions: int(ro.afterCompactions, dRo.afterCompactions, 1),
      hotRollbackFormalTurns: int(ro.hotRollbackFormalTurns, dRo.hotRollbackFormalTurns, 1),
      maxRetainedRetiredCores: int(ro.maxRetainedRetiredCores, dRo.maxRetainedRetiredCores, 0),
      pruneWorkItemsOutsideHotZone: bool(
        ro.pruneWorkItemsOutsideHotZone,
        dRo.pruneWorkItemsOutsideHotZone,
      ),
      keepPlanItems: bool(ro.keepPlanItems, dRo.keepPlanItems),
    },
    notifications: {
      bark: {
        enabled: bool(bark.enabled, dBark.enabled),
        url: optStr(bark.url, dBark.url),
        group: str(bark.group, dBark.group),
        useAuxSummary: bool(bark.useAuxSummary, dBark.useAuxSummary),
        summaryMaxChars: int(bark.summaryMaxChars, dBark.summaryMaxChars, 8, 60),
        summaryTimeoutMs: num(bark.summaryTimeoutMs, dBark.summaryTimeoutMs, 1_000),
        events: {
          completed: bool(barkEv.completed, dBarkEv.completed),
          approval: bool(barkEv.approval, dBarkEv.approval),
          userInput: bool(barkEv.userInput, dBarkEv.userInput),
          failed: bool(barkEv.failed, dBarkEv.failed),
        },
      },
    },
    traffic: {
      enabled: bool(tr.enabled, dTr.enabled),
      mihomoSocketPath: optStr(tr.mihomoSocketPath, dTr.mihomoSocketPath),
      mihomoUrl: optStr(tr.mihomoUrl, dTr.mihomoUrl),
      mihomoSecret: optStr(tr.mihomoSecret, dTr.mihomoSecret),
      pollIntervalMs: int(tr.pollIntervalMs, dTr.pollIntervalMs, 1_000),
      meteredProxies: strArr(tr.meteredProxies, dTr.meteredProxies),
      hourlyBudgetBytes: num(tr.hourlyBudgetBytes, dTr.hourlyBudgetBytes, 1024 * 1024),
      dailyBudgetBytes: num(tr.dailyBudgetBytes, dTr.dailyBudgetBytes, 1024 * 1024),
      domainSpikeBytes: num(tr.domainSpikeBytes, dTr.domainSpikeBytes, 1024 * 1024),
      idleCircuitBreakerCount: int(tr.idleCircuitBreakerCount, dTr.idleCircuitBreakerCount, 1),
      idleCircuitBreakerWindowMs: int(
        tr.idleCircuitBreakerWindowMs,
        dTr.idleCircuitBreakerWindowMs,
        10_000,
      ),
      alertCooldownMs: int(tr.alertCooldownMs, dTr.alertCooldownMs, 60_000),
      retentionDays: int(tr.retentionDays, dTr.retentionDays, 1),
    },
  };
}

const policyCache = new Map<
  string,
  { readonly mtimeMs: number; readonly policy: ContextPolicyConfig }
>();
const policyPath = (stateDir: string) => NodePath.join(stateDir, CONTEXT_POLICY_FILENAME);

export function readContextPolicySync(stateDir: string | undefined): ContextPolicyConfig {
  if (!stateDir) return DEFAULT_CONTEXT_POLICY;
  const filePath = policyPath(stateDir);
  try {
    const stat = NodeFS.statSync(filePath);
    const cached = policyCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.policy;
    const policy = normalizeContextPolicy(JSON.parse(NodeFS.readFileSync(filePath, "utf8")));
    policyCache.set(filePath, { mtimeMs: stat.mtimeMs, policy });
    return policy;
  } catch {
    return DEFAULT_CONTEXT_POLICY;
  }
}

export function hasContextPolicyFile(stateDir: string | undefined): boolean {
  if (!stateDir) return false;
  try {
    return NodeFS.existsSync(policyPath(stateDir));
  } catch {
    return false;
  }
}
