// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolves traffic.sqlite3 path inside server stateDir.
import * as NodePath from "node:path";
import {
  type OrchestrationV2DomainEvent,
  type TrafficAcknowledgeAlertsInput,
  type TrafficAcknowledgeAlertsResult,
  type TrafficAlertKind,
  type TrafficAlertRecord,
  type TrafficAlertSeverity,
  type TrafficColdStartReason,
  type TrafficDiagnoseInput,
  type TrafficOperationError,
  type TrafficResetCircuitBreakerInput,
  type TrafficResetCircuitBreakerResult,
  type TrafficSnapshot,
  type TrafficSnapshotInput,
  type TrafficTrippedThread,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { completeAuxText } from "../auxModel/AuxModelRouter.ts";
import { readContextPolicySync, type TrafficMonitorPolicy } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { parseBarkTarget, sendBarkNotification } from "../notifications/BarkNotificationService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import {
  describeMihomoEndpoint,
  fetchMihomoConnections,
  MihomoDeltaTracker,
  type MihomoFetcher,
} from "./MihomoTrafficCollector.ts";
import {
  registerTrafficMonitorHook,
  type ReportTrafficColdStartInput,
} from "./TrafficMonitorHook.ts";
import { TrafficStore } from "./TrafficStore.ts";

const TRAFFIC_DB_FILENAME = "traffic.sqlite3";

const WHITELISTED_IDLE_REASONS = new Set<TrafficColdStartReason>([
  "turn",
  "quota_renew",
  "manual_refresh",
  "auth",
]);

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const DAILY_BUDGET_MIN_RECENT_HOUR_BYTES = 10 * 1024 * 1024;
const DAILY_BUDGET_MIN_COOLDOWN_MS = 6 * 3_600_000;

export function shouldTriggerDailyBudgetReview(input: {
  readonly dailyMeteredBytes: number;
  readonly dailyBudgetBytes: number;
  readonly recentHourMeteredBytes: number;
  readonly hourlyBudgetBytes: number;
}): boolean {
  if (input.dailyMeteredBytes < input.dailyBudgetBytes) return false;
  const minRecentHourBytes = Math.min(
    DAILY_BUDGET_MIN_RECENT_HOUR_BYTES,
    Math.max(1, Math.floor(input.hourlyBudgetBytes * 0.25)),
  );
  return input.recentHourMeteredBytes >= minRecentHourBytes;
}

const DIAGNOSIS_SYSTEM_PROMPT = `你是 T3 Code 本地流量监控与省流诊断助手。
请根据提供的本机 Mihomo 代理流量汇总、计费出口（如 USB）消耗、进程/域名排行、以及 T3 内部冷启动记录，判断是否存在真正的异常偷跑或高价值省流优化空间。
严格只输出 JSON，不要包含 Markdown 代码块或任何多余文字，字段如下：
{
  "shouldNotify": boolean,
  "severity": "info" | "warn" | "critical",
  "title": string,
  "summary": string,
  "rootCause": string,
  "advice": string[],
  "barkSummary": string
}
判定原则：
1. 若属于用户正常主动对话产生的大流量（例如活跃回合期间的 API/图片传输，且无空闲违规冷启动），请将 shouldNotify 设为 false、severity 设为 "info"，避免无意义打扰。
2. 区分“近 1 小时实时增量”与“24 小时历史累计”：若近 1 小时计费流量很低（如 < 10 MB）且近 1 小时空闲违规冷启动为 0，说明高额 24h 累计只是历史旧数据，必须将 shouldNotify 设为 false、severity 设为 "info"。
3. agy/claude 等进程名可能包含用户在 T3 外部直接运行的独立 CLI；若无近期 T3 空闲违规冷启动（idle=true 且 whitelisted=false），不要将外部 CLI 流量归因于 T3 空闲偷跑。
4. 若发现近期 T3 空闲期间的异常后台冷启动、死循环、或计费出口正在被非预期进程/非必要域名显著消耗，请将 shouldNotify 设为 true，severity 设为 "warn" 或 "critical"，并给出 1-3 条具体可执行的中文优化建议。
5. 提醒：不要建议把 *.googleapis.com 移出计费出口（用户明确保留）。
6. barkSummary 控制在 45 个汉字以内，精炼直观。`;

export interface AuxDiagnosisParsed {
  readonly shouldNotify: boolean;
  readonly severity: TrafficAlertSeverity;
  readonly title: string;
  readonly summary: string;
  readonly rootCause: string;
  readonly advice: ReadonlyArray<string>;
  readonly barkSummary: string;
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function parseAuxDiagnosisJson(
  raw: string,
  fallback: {
    readonly title: string;
    readonly summary: string;
    readonly severity: TrafficAlertSeverity;
  },
): AuxDiagnosisParsed {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/iu, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  const jsonText = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const severityRaw = parsed.severity;
    const severity: TrafficAlertSeverity =
      severityRaw === "critical" || severityRaw === "warn" || severityRaw === "info"
        ? severityRaw
        : fallback.severity;
    const advice = Array.isArray(parsed.advice)
      ? parsed.advice
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim())
          .slice(0, 5)
      : [];
    const title =
      typeof parsed.title === "string" && parsed.title.trim().length > 0
        ? parsed.title.trim()
        : fallback.title;
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim().length > 0
        ? parsed.summary.trim()
        : fallback.summary;
    const rootCause =
      typeof parsed.rootCause === "string" && parsed.rootCause.trim().length > 0
        ? parsed.rootCause.trim()
        : summary;
    const barkSummary =
      typeof parsed.barkSummary === "string" && parsed.barkSummary.trim().length > 0
        ? parsed.barkSummary.trim()
        : summary;
    return {
      shouldNotify: parsed.shouldNotify === true,
      severity,
      title,
      summary,
      rootCause,
      advice,
      barkSummary,
    };
  } catch {
    return {
      shouldNotify: false,
      severity: fallback.severity,
      title: fallback.title,
      summary: fallback.summary,
      rootCause: cleaned.slice(0, 240) || fallback.summary,
      advice: [],
      barkSummary: fallback.summary,
    };
  }
}

export type TrafficAuxAnalyzer = (prompt: string) => Promise<{
  readonly text: string;
  readonly model: string | null;
}>;

export interface TrafficMonitorServiceOptions {
  readonly dbPath?: string;
  readonly fetcher?: MihomoFetcher;
  readonly auxAnalyzer?: TrafficAuxAnalyzer;
  readonly barkSender?: typeof sendBarkNotification;
  readonly disableBackgroundLoops?: boolean;
}

export interface TrafficMonitorServiceShape {
  readonly getSnapshot: (
    input: TrafficSnapshotInput,
  ) => Effect.Effect<TrafficSnapshot, TrafficOperationError>;
  readonly diagnose: (
    input: TrafficDiagnoseInput,
  ) => Effect.Effect<TrafficAlertRecord, TrafficOperationError>;
  readonly acknowledgeAlerts: (
    input: TrafficAcknowledgeAlertsInput,
  ) => Effect.Effect<TrafficAcknowledgeAlertsResult, TrafficOperationError>;
  readonly resetCircuitBreaker: (
    input: TrafficResetCircuitBreakerInput,
  ) => Effect.Effect<TrafficResetCircuitBreakerResult, TrafficOperationError>;
  readonly pollOnce: () => Effect.Effect<void>;
  readonly evaluateRules: () => Effect.Effect<void>;
  readonly recordColdStart: (input: ReportTrafficColdStartInput) => void;
  readonly isThreadCircuitTripped: (threadId: string) => boolean;
}

export class TrafficMonitorService extends Context.Service<
  TrafficMonitorService,
  TrafficMonitorServiceShape
>()("t3/traffic/TrafficMonitorService") {}

function resolveWindowHours(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return 24;
  if (requested <= 1) return 1;
  if (requested <= 6) return 6;
  if (requested <= 24) return 24;
  return 168;
}

function resolveTimelineBucketMs(windowHours: number): number {
  if (windowHours <= 1) return 5 * 60_000;
  if (windowHours <= 6) return 15 * 60_000;
  if (windowHours <= 24) return 60 * 60_000;
  return 6 * 60 * 60_000;
}

const make = Effect.fn("TrafficMonitorService.make")(function* (
  options?: TrafficMonitorServiceOptions,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const platform = yield* HostProcess.Platform;
  const defaultMihomoSocketPath = platform === "win32" ? "\\\\.\\pipe\\Sparkle\\mihomo" : "";
  const stateDir = serverConfig.stateDir;
  const dbPath = options?.dbPath ?? NodePath.join(stateDir, TRAFFIC_DB_FILENAME);
  const store = yield* Effect.acquireRelease(
    Effect.sync(() => new TrafficStore(dbPath)),
    (opened) =>
      Effect.sync(() => {
        registerTrafficMonitorHook(null);
        opened.close();
      }),
  );

  const fetcher: MihomoFetcher =
    options?.fetcher ?? ((endpoint) => fetchMihomoConnections(endpoint));
  const barkSender = options?.barkSender ?? sendBarkNotification;
  const deltaTracker = new MihomoDeltaTracker();

  const activeRuns = new Set<string>();
  const trippedThreads = new Map<string, TrafficTrippedThread>();
  const alertCooldowns = new Map<string, number>();

  let idleSinceMs: number | null = yield* Clock.currentTimeMillis;
  let collectorConnected = false;
  let collectorLastSampleIso: string | null = null;
  let collectorActiveConnections = 0;
  let collectorError: string | null = null;
  let lastPruneMs = 0;

  const readPolicy = (): TrafficMonitorPolicy => {
    const policy = readContextPolicySync(stateDir).traffic;
    if (!policy.mihomoSocketPath && !policy.mihomoUrl && defaultMihomoSocketPath) {
      return { ...policy, mihomoSocketPath: defaultMihomoSocketPath };
    }
    return policy;
  };
  const isT3Idle = (): boolean => activeRuns.size === 0;

  const buildSnapshotSync = (windowHours: number, nowMs: number): TrafficSnapshot => {
    const policy = readPolicy();
    const sinceMs = nowMs - windowHours * 3_600_000;
    const kpisRaw = store.queryWindowKpis(sinceMs, nowMs);
    const meteredBudgetBytes =
      windowHours >= 24
        ? policy.dailyBudgetBytes * Math.max(1, windowHours / 24)
        : policy.hourlyBudgetBytes * windowHours;

    return {
      generatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      windowHours,
      collector: {
        connected: collectorConnected,
        endpoint: describeMihomoEndpoint({
          socketPath: policy.mihomoSocketPath,
          url: policy.mihomoUrl,
          secret: policy.mihomoSecret,
          meteredProxies: policy.meteredProxies,
        }),
        lastSampleAt: collectorLastSampleIso,
        activeConnections: collectorActiveConnections,
        error: collectorError,
      },
      idleState: {
        isIdle: isT3Idle(),
        activeRuns: activeRuns.size,
        idleSinceAt:
          idleSinceMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(idleSinceMs)),
      },
      policy: {
        enabled: policy.enabled,
        meteredProxies: [...policy.meteredProxies],
        hourlyBudgetBytes: policy.hourlyBudgetBytes,
        dailyBudgetBytes: policy.dailyBudgetBytes,
        domainSpikeBytes: policy.domainSpikeBytes,
      },
      kpis: {
        ...kpisRaw,
        meteredBudgetBytes,
        openAlertCount: store.countOpenAlerts(),
      },
      timeline: store.queryTimeline(sinceMs, nowMs, resolveTimelineBucketMs(windowHours)),
      topDomains: store.queryTopDomains(sinceMs, nowMs, 20),
      topProcesses: store.queryTopProcesses(sinceMs, nowMs, 15),
      coldStarts: store.queryRecentColdStarts(sinceMs, 50),
      trippedThreads: [...trippedThreads.values()].toSorted((a, b) => b.trippedAt - a.trippedAt),
      alerts: store.queryRecentAlerts(1),
    };
  };

  const buildDiagnosisPrompt = (
    triggerReason: string,
    snapshot: TrafficSnapshot,
    recentHourKpis: {
      readonly meteredBytes: number;
      readonly t3IdleBytes: number;
      readonly idleViolationCount: number;
    },
  ): string => {
    const lines = [
      `触发原因: ${triggerReason}`,
      `统计窗口: 最近 ${snapshot.windowHours} 小时`,
      `T3 当前状态: ${snapshot.idleState.isIdle ? "空闲 (0 活跃回合)" : `活跃 (${snapshot.idleState.activeRuns} 个活跃回合)`}`,
      `近 1 小时实时增量: 计费出口=${formatBytesCompact(recentHourKpis.meteredBytes)}, T3 空闲=${formatBytesCompact(recentHourKpis.t3IdleBytes)}, 空闲违规=${recentHourKpis.idleViolationCount} 次`,
      `窗口计费出口 (${snapshot.policy.meteredProxies.join("/") || "无"}): ${formatBytesCompact(snapshot.kpis.meteredBytes)} (上传 ${formatBytesCompact(snapshot.kpis.meteredUploadBytes)} / 下载 ${formatBytesCompact(snapshot.kpis.meteredDownloadBytes)})`,
      `分类汇总: T3 活跃=${formatBytesCompact(snapshot.kpis.t3ActiveBytes)}, T3 空闲=${formatBytesCompact(snapshot.kpis.t3IdleBytes)}, 外部计费进程=${formatBytesCompact(snapshot.kpis.externalMeteredBytes)}`,
      `T3 冷启动: 总计 ${snapshot.kpis.coldStartCount} 次，空闲违规 ${snapshot.kpis.idleViolationCount} 次，熔断线程 ${snapshot.trippedThreads.length} 个`,
      `说明: agy/claude 进程名可能包含用户在 T3 外部直接运行的独立 CLI，仅当存在近期 T3 空闲违规冷启动时才归因于 T3 后台偷跑。`,
      "",
      "Top 域名:",
      ...snapshot.topDomains
        .slice(0, 10)
        .map(
          (row) =>
            `- ${row.host} [${row.proxy}${row.metered ? ",计费" : ""}] 总计 ${formatBytesCompact(row.totalBytes)} (上 ${formatBytesCompact(row.uploadBytes)} / 下 ${formatBytesCompact(row.downloadBytes)}, ${row.connections} 连接, 进程: ${row.processes.join(",")})`,
        ),
      "",
      "Top 进程:",
      ...snapshot.topProcesses
        .slice(0, 8)
        .map(
          (row) =>
            `- ${row.process} [${row.isT3 ? "T3" : "外部"}, ${row.proxy}] 总计 ${formatBytesCompact(row.totalBytes)} (${row.connections} 连接)`,
        ),
      "",
      "近期 T3 冷启动:",
      ...snapshot.coldStarts
        .slice(0, 10)
        .map(
          (row) =>
            `- ${row.provider} reason=${row.reason} idle=${row.isIdle} whitelisted=${row.whitelisted} thread=${row.threadId ?? "-"} ${row.detail ?? ""}`,
        ),
    ];
    return lines.join("\n");
  };

  const runAuxReview = Effect.fn("TrafficMonitorService.runAuxReview")(function* (input: {
    readonly kind: TrafficAlertKind;
    readonly triggerReason: string;
    readonly windowHours: number;
    readonly defaultSeverity: TrafficAlertSeverity;
    readonly defaultTitle: string;
    readonly allowBark: boolean;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const snapshot = buildSnapshotSync(input.windowHours, nowMs);
    const recentHourKpis = store.queryWindowKpis(nowMs - 3_600_000, nowMs);
    const prompt = buildDiagnosisPrompt(input.triggerReason, snapshot, recentHourKpis);

    const auxResult = yield* Effect.tryPromise({
      try: async () => {
        if (options?.auxAnalyzer) {
          return await options.auxAnalyzer(prompt);
        }
        const completion = await completeAuxText(stateDir, {
          profile: "decision",
          system: DIAGNOSIS_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt }],
          maxTokens: 512,
        });
        return { text: completion.text, model: completion.model };
      },
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(
      Effect.match({
        onFailure: (message) => ({
          text: "",
          model: null as string | null,
          error: message,
        }),
        onSuccess: (value) => ({ ...value, error: null as string | null }),
      }),
    );

    const parsed = auxResult.text
      ? parseAuxDiagnosisJson(auxResult.text, {
          title: input.defaultTitle,
          summary: input.triggerReason,
          severity: input.defaultSeverity,
        })
      : {
          shouldNotify: input.kind === "circuit_breaker" || input.kind === "idle_violation",
          severity: input.defaultSeverity,
          title: input.defaultTitle,
          summary: auxResult.error
            ? `${input.triggerReason}（58597 暂不可用: ${auxResult.error}）`
            : input.triggerReason,
          rootCause: input.triggerReason,
          advice: [],
          barkSummary: input.triggerReason,
        };

    const alert = store.recordAlert({
      createdAt: nowMs,
      kind: input.kind,
      severity: parsed.severity,
      title: parsed.title,
      summary: parsed.summary,
      rootCause: parsed.rootCause,
      advice: parsed.advice,
      shouldNotify: parsed.shouldNotify,
      notifiedAt: null,
      model: auxResult.model,
    });

    if (input.allowBark && parsed.shouldNotify) {
      const barkPolicy = readContextPolicySync(stateDir).notifications.bark;
      const target = barkPolicy.enabled ? parseBarkTarget(barkPolicy.url) : null;
      if (target) {
        const sent = yield* Effect.tryPromise({
          try: () =>
            barkSender({
              target,
              payload: {
                title: `[流量预警] ${parsed.title}`,
                body: parsed.barkSummary,
                group: barkPolicy.group,
                level: parsed.severity === "critical" ? "timeSensitive" : "active",
              },
            }),
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }).pipe(
          Effect.match({
            onFailure: (reason) => {
              return reason;
            },
            onSuccess: () => null,
          }),
        );
        if (sent === null) {
          store.markAlertNotified(alert.id, nowMs);
          return { ...alert, notifiedAt: nowMs };
        }
        yield* Effect.logWarning("traffic bark alert push failed", {
          alertId: alert.id,
          reason: sent,
        });
      }
    }

    return alert;
  });

  const canTriggerKind = (kind: string, nowMs: number, cooldownMs: number): boolean => {
    const last = alertCooldowns.get(kind);
    if (last !== undefined && nowMs - last < cooldownMs) return false;
    alertCooldowns.set(kind, nowMs);
    return true;
  };

  const pollOnce = Effect.fn("TrafficMonitorService.pollOnce")(function* () {
    const policy = readPolicy();
    if (!policy.enabled) return;

    const endpoint = {
      socketPath: policy.mihomoSocketPath,
      url: policy.mihomoUrl,
      secret: policy.mihomoSecret,
      meteredProxies: policy.meteredProxies,
    };
    if (!endpoint.socketPath && !endpoint.url) {
      collectorConnected = false;
      collectorError = "Mihomo endpoint not configured";
      return;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const fetched = yield* Effect.tryPromise({
      try: () => fetcher(endpoint),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(
      Effect.match({
        onFailure: (message) => ({ ok: false as const, message }),
        onSuccess: (data) => ({ ok: true as const, data }),
      }),
    );

    if (!fetched.ok) {
      collectorConnected = false;
      collectorError = fetched.message;
      return;
    }

    collectorConnected = true;
    collectorError = null;
    collectorLastSampleIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));

    const result = deltaTracker.ingest(fetched.data, {
      nowMs,
      isIdle: isT3Idle(),
      meteredProxies: policy.meteredProxies,
    });
    collectorActiveConnections = result.activeConnections;

    if (result.deltas.length > 0) {
      store.recordTrafficDeltas(result.deltas);
    }

    if (nowMs - lastPruneMs >= 6 * 3_600_000) {
      lastPruneMs = nowMs;
      const cutoff = nowMs - policy.retentionDays * 24 * 3_600_000;
      store.pruneOlderThan(cutoff);
    }
  });

  const evaluateRules = Effect.fn("TrafficMonitorService.evaluateRules")(function* () {
    const policy = readPolicy();
    if (!policy.enabled) return;

    const nowMs = yield* Clock.currentTimeMillis;

    // 1. Check strict idle violation cold starts (T3-internal only) in the last 10 minutes.
    const recentColdStarts = store.queryRecentColdStarts(nowMs - 10 * 60_000, 20);
    const recentIdleViolations = recentColdStarts.filter((row) => row.isIdle && !row.whitelisted);
    if (
      recentIdleViolations.length > 0 &&
      canTriggerKind("idle_violation", nowMs, Math.min(policy.alertCooldownMs, 10 * 60_000))
    ) {
      const sample = recentIdleViolations[0]!;
      yield* runAuxReview({
        kind: "idle_violation",
        triggerReason: `T3 空闲期间检测到 ${recentIdleViolations.length} 次非白名单后台冷启动（如 ${sample.provider}/${sample.reason}）`,
        windowHours: 1,
        defaultSeverity: "critical",
        defaultTitle: "T3 空闲后台冷启动异常",
        allowBark: true,
      });
      return;
    }

    // 2. Metered proxy hourly budget check -> review via 58597 (never raw Bark push).
    const hourlyMetered = store.queryRecentMeteredBytes(nowMs - 3_600_000);
    if (
      hourlyMetered >= policy.hourlyBudgetBytes &&
      canTriggerKind("budget_hourly", nowMs, policy.alertCooldownMs)
    ) {
      yield* runAuxReview({
        kind: "budget_hourly",
        triggerReason: `计费出口近 1 小时流量达 ${formatBytesCompact(hourlyMetered)}（阈值 ${formatBytesCompact(policy.hourlyBudgetBytes)}）`,
        windowHours: 1,
        defaultSeverity: "warn",
        defaultTitle: "计费出口小时流量超阈值",
        allowBark: true,
      });
      return;
    }

    // 3. Metered proxy daily budget check -> review via 58597 only when recent traffic is still active.
    const dailyMetered = store.queryRecentMeteredBytes(nowMs - 24 * 3_600_000);
    if (
      shouldTriggerDailyBudgetReview({
        dailyMeteredBytes: dailyMetered,
        dailyBudgetBytes: policy.dailyBudgetBytes,
        recentHourMeteredBytes: hourlyMetered,
        hourlyBudgetBytes: policy.hourlyBudgetBytes,
      }) &&
      canTriggerKind(
        "budget_daily",
        nowMs,
        Math.max(policy.alertCooldownMs * 6, DAILY_BUDGET_MIN_COOLDOWN_MS),
      )
    ) {
      yield* runAuxReview({
        kind: "budget_daily",
        triggerReason: `计费出口近 24 小时累计流量达 ${formatBytesCompact(dailyMetered)}（阈值 ${formatBytesCompact(policy.dailyBudgetBytes)}）`,
        windowHours: 24,
        defaultSeverity: "warn",
        defaultTitle: "计费出口日累计流量超阈值",
        allowBark: true,
      });
      return;
    }

    // 4. Single-domain 10-minute spike -> review via 58597.
    const topSpike = store.queryTopDomainSpike(nowMs - 10 * 60_000);
    if (
      topSpike &&
      topSpike.totalBytes >= policy.domainSpikeBytes &&
      canTriggerKind(`domain_spike:${topSpike.host}`, nowMs, policy.alertCooldownMs)
    ) {
      yield* runAuxReview({
        kind: "domain_spike",
        triggerReason: `域名 ${topSpike.host}（${topSpike.proxy}）10 分钟内突增 ${formatBytesCompact(topSpike.totalBytes)}`,
        windowHours: 1,
        defaultSeverity: "warn",
        defaultTitle: `单域名流量尖峰: ${topSpike.host}`,
        allowBark: true,
      });
    }
  });

  const recordColdStart = (input: ReportTrafficColdStartInput): void => {
    const policy = readPolicy();
    if (!policy.enabled) return;
    // @effect-diagnostics-next-line globalDate:off -- Synchronous hook callback invoked outside Effect context.
    const nowMs = Date.now();
    const idle = isT3Idle();
    const whitelisted = !idle || WHITELISTED_IDLE_REASONS.has(input.reason);

    store.recordColdStart({
      at: nowMs,
      provider: input.provider,
      reason: input.reason,
      threadId: input.threadId ?? null,
      isIdle: idle,
      whitelisted,
      durationMs: input.durationMs ?? null,
      detail: input.detail ?? null,
    });

    if (idle && !whitelisted && input.threadId) {
      const count = store.queryIdleViolationsForThread(
        input.threadId,
        nowMs - policy.idleCircuitBreakerWindowMs,
      );
      if (count >= policy.idleCircuitBreakerCount && !trippedThreads.has(input.threadId)) {
        trippedThreads.set(input.threadId, {
          threadId: input.threadId,
          trippedAt: nowMs,
          reason: `${input.provider}/${input.reason}`,
          count,
        });
        store.recordAlert({
          createdAt: nowMs,
          kind: "circuit_breaker",
          severity: "critical",
          title: `已自动熔断空闲异常线程`,
          summary: `线程 ${input.threadId} 在空闲状态下短时间内触发 ${count} 次 ${input.provider}/${input.reason} 冷启动，已暂停其后台历史同步。`,
          rootCause: `空闲线程后台重复冷启动（${input.provider}/${input.reason}）`,
          advice: ["在流量监控面板检查该线程的近期冷启动明细，确认不再循环后可手动解除熔断。"],
          shouldNotify: true,
          notifiedAt: null,
          model: null,
        });
      }
    }
  };

  const isThreadCircuitTripped = (threadId: string): boolean => trippedThreads.has(threadId);

  registerTrafficMonitorHook({
    recordColdStart,
    isThreadCircuitTripped,
  });

  const handleDomainEvent = Effect.fn("TrafficMonitorService.handleDomainEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (event.type !== "run.updated") return;
    const runId = event.payload.id;
    const status = event.payload.status;
    const wasIdle = activeRuns.size === 0;
    if (ACTIVE_RUN_STATUSES.has(status)) {
      const isNewRun = !activeRuns.has(runId);
      activeRuns.add(runId);
      idleSinceMs = null;
      if (isNewRun && status === "starting") {
        recordColdStart({
          provider: String(event.payload.providerInstanceId),
          reason: "turn",
          threadId: event.threadId,
          detail: `run ${runId}`,
        });
      }
    } else {
      activeRuns.delete(runId);
      if (!wasIdle && activeRuns.size === 0) {
        idleSinceMs = yield* Clock.currentTimeMillis;
      }
    }
  });

  if (!options?.disableBackgroundLoops) {
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, handleDomainEvent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("traffic monitor domain event stream stopped", { cause }),
        ),
      ),
    );

    const pollIntervalMs = readPolicy().pollIntervalMs;
    yield* forkParked(
      pollOnce().pipe(
        Effect.catchCause((cause) => Effect.logWarning("traffic monitor poll failed", { cause })),
        Effect.repeat(Schedule.spaced(Duration.millis(pollIntervalMs))),
      ),
    );

    yield* forkParked(
      Effect.sleep(Duration.seconds(30)).pipe(
        Effect.andThen(
          evaluateRules().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("traffic monitor rule evaluation failed", { cause }),
            ),
            Effect.repeat(Schedule.spaced(Duration.seconds(30))),
          ),
        ),
      ),
    );
  }

  const getSnapshot = Effect.fn("TrafficMonitorService.getSnapshot")(function* (
    input: TrafficSnapshotInput,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const windowHours = resolveWindowHours(input.windowHours);
    return buildSnapshotSync(windowHours, nowMs);
  });

  const diagnose = Effect.fn("TrafficMonitorService.diagnose")(function* (
    input: TrafficDiagnoseInput,
  ) {
    const windowHours = resolveWindowHours(input.windowHours);
    return yield* runAuxReview({
      kind: "manual_diagnosis",
      triggerReason: `用户手动触发最近 ${windowHours} 小时流量深度诊断`,
      windowHours,
      defaultSeverity: "info",
      defaultTitle: "58597 流量诊断报告",
      allowBark: false,
    });
  });

  const acknowledgeAlerts = Effect.fn("TrafficMonitorService.acknowledgeAlerts")(function* (
    input: TrafficAcknowledgeAlertsInput,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const acknowledgedCount = store.acknowledgeAlerts(input.alertId, nowMs);
    return { acknowledgedCount } satisfies TrafficAcknowledgeAlertsResult;
  });

  const resetCircuitBreaker = Effect.fn("TrafficMonitorService.resetCircuitBreaker")(function* (
    input: TrafficResetCircuitBreakerInput,
  ) {
    if (input.threadId) {
      const existed = trippedThreads.delete(input.threadId);
      return { resetCount: existed ? 1 : 0 } satisfies TrafficResetCircuitBreakerResult;
    }
    const count = trippedThreads.size;
    trippedThreads.clear();
    return { resetCount: count } satisfies TrafficResetCircuitBreakerResult;
  });

  return {
    getSnapshot,
    diagnose,
    acknowledgeAlerts,
    resetCircuitBreaker,
    pollOnce,
    evaluateRules,
    recordColdStart,
    isThreadCircuitTripped,
  } satisfies TrafficMonitorServiceShape;
});

export const layer = Layer.effect(TrafficMonitorService, make());
