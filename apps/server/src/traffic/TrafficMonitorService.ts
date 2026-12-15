/**
 * Effect service polling Mihomo traffic, auditing T3 idle cold starts, tripping per-thread circuit breakers, and pushing Bark/aux alerts.
 * Provided via `serverCustom.ts` and exposed in `wsCustom.ts`; observes `OrchestratorV2` domain events and registers `TrafficMonitorHook.ts`.
 * Persists metrics in `<stateDir>/traffic.sqlite3` and hot-reloads endpoints/budgets from `context-policy.json` (`traffic`).
 */

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves traffic.sqlite3 path inside server stateDir.
import * as NodePath from "node:path";
import type * as C from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { completeAuxText, extractJsonObject } from "../auxModel/AuxModelRouter.ts";
import { readContextPolicySync, type TrafficMonitorPolicy } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { parseBarkTarget, sendBarkNotification } from "../notifications/BarkNotificationService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import {
  describeMihomoEndpoint,
  fetchMihomoConnections,
  MihomoDeltaTracker,
} from "./MihomoTrafficCollector.ts";
import {
  registerTrafficMonitorHook,
  type ReportTrafficColdStartInput,
} from "./TrafficMonitorHook.ts";
import { TrafficStore } from "./TrafficStore.ts";

const WHITELISTED_REASONS = new Set<C.TrafficColdStartReason>([
  "turn",
  "quota_renew",
  "manual_refresh",
  "auth",
]);
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const SEVERITIES = new Set<C.TrafficAlertSeverity>(["info", "warn", "critical"]);
const WINDOW_BUCKETS = [
  [1, 300_000],
  [6, 900_000],
  [24, 3_600_000],
  [168, 21_600_000],
] as const;
const DIAGNOSIS_SYSTEM_PROMPT = `你是 T3 Code 本地流量监控与省流诊断助手。
请根据提供的本机 Mihomo 代理流量汇总、计费出口（如 USB）消耗、进程/域名排行、以及 T3 内部冷启动记录，判断是否存在真正的异常偷跑或高价值省流优化空间。
严格只输出 JSON，不要包含 Markdown 代码块或任何多余文字，字段如下：
{"shouldNotify":boolean,"severity":"info"|"warn"|"critical","title":string,"summary":string,"rootCause":string,"advice":string[],"barkSummary":string}
判定原则：
1. 若属于用户正常主动对话产生的大流量（例如活跃回合期间的 API/图片传输，且无空闲违规冷启动），请将 shouldNotify 设为 false、severity 设为 "info"，避免无意义打扰。
2. 区分“近 1 小时实时增量”与“24 小时历史累计”：若近 1 小时计费流量很低（如 < 10 MB）且近 1 小时空闲违规冷启动为 0，说明高额 24h 累计只是历史旧数据，必须将 shouldNotify 设为 false、severity 设为 "info"。
3. agy/claude 进程名可能包含用户在 T3 外部直接运行的独立 CLI；若无近期 T3 空闲违规冷启动（idle=true 且 whitelisted=false），不要将外部 CLI 流量归因于 T3 空闲偷跑。
4. 若发现近期 T3 空闲期间的异常后台冷启动、死循环、或计费出口正在被非预期进程/非必要域名显著消耗，请将 shouldNotify 设为 true，severity 设为 "warn" 或 "critical"，并给出 1-3 条具体可执行的中文优化建议。
5. 提醒：不要建议把 *.googleapis.com 移出计费出口（用户明确保留）。
6. barkSummary 控制在 45 个汉字以内，精炼直观。`;

// Gate daily budget alerts on recent-hour activity so stale 24h totals do not keep re-alerting after traffic subsides.
export const shouldTriggerDailyBudgetReview = (i: {
  readonly dailyMeteredBytes: number;
  readonly dailyBudgetBytes: number;
  readonly recentHourMeteredBytes: number;
  readonly hourlyBudgetBytes: number;
}) =>
  i.dailyMeteredBytes >= i.dailyBudgetBytes &&
  i.recentHourMeteredBytes >=
    Math.min(10 * 1024 * 1024, Math.max(1, Math.floor(i.hourlyBudgetBytes * 0.25)));

const fmtBytes = (b: number) =>
  !Number.isFinite(b) || b <= 0
    ? "0 B"
    : b < 1024
      ? `${Math.round(b)} B`
      : b < 1024 ** 2
        ? `${(b / 1024).toFixed(1)} KB`
        : b < 1024 ** 3
          ? `${(b / 1024 ** 2).toFixed(2)} MB`
          : `${(b / 1024 ** 3).toFixed(2)} GB`;
const resolveWindow = (req: number | undefined) => {
  const h = req === undefined || !Number.isFinite(req) ? 24 : req;
  return WINDOW_BUCKETS.find(([maxH]) => h <= maxH) ?? WINDOW_BUCKETS[3];
};
const mihomoEp = (p: TrafficMonitorPolicy) => ({
  socketPath: p.mihomoSocketPath,
  url: p.mihomoUrl,
  secret: p.mihomoSecret,
  meteredProxies: p.meteredProxies,
});

export function parseAuxDiagnosisJson(
  raw: string,
  fb: {
    readonly title: string;
    readonly summary: string;
    readonly severity: C.TrafficAlertSeverity;
  },
) {
  const p = extractJsonObject(raw);
  if (!p)
    return {
      shouldNotify: false,
      ...fb,
      rootCause: raw.trim().slice(0, 240) || fb.summary,
      advice: [] as ReadonlyArray<string>,
      barkSummary: fb.summary,
    };
  const str = (v: unknown, def: string) => (typeof v === "string" && v.trim() ? v.trim() : def);
  const summary = str(p.summary, fb.summary);
  return {
    shouldNotify: p.shouldNotify === true,
    severity: SEVERITIES.has(p.severity as C.TrafficAlertSeverity)
      ? (p.severity as C.TrafficAlertSeverity)
      : fb.severity,
    title: str(p.title, fb.title),
    summary,
    rootCause: str(p.rootCause, summary),
    advice: (Array.isArray(p.advice)
      ? p.advice
          .filter((e): e is string => typeof e === "string" && !!e.trim())
          .map((e) => e.trim())
          .slice(0, 5)
      : []) as ReadonlyArray<string>,
    barkSummary: str(p.barkSummary, summary),
  };
}

const buildPrompt = (
  reason: string,
  s: C.TrafficSnapshot,
  hr: ReturnType<TrafficStore["queryWindowKpis"]>,
) =>
  [
    `触发原因: ${reason}`,
    `统计窗口: 最近 ${s.windowHours} 小时`,
    `T3 当前状态: ${s.idleState.isIdle ? "空闲 (0 活跃回合)" : `活跃 (${s.idleState.activeRuns} 个活跃回合)`}`,
    `近 1 小时实时增量: 计费出口=${fmtBytes(hr.meteredBytes)}, T3 空闲=${fmtBytes(hr.t3IdleBytes)}, 空闲违规=${hr.idleViolationCount} 次`,
    `窗口计费出口 (${s.policy.meteredProxies.join("/") || "无"}): ${fmtBytes(s.kpis.meteredBytes)} (上传 ${fmtBytes(s.kpis.meteredUploadBytes)} / 下载 ${fmtBytes(s.kpis.meteredDownloadBytes)})`,
    `分类汇总: T3 活跃=${fmtBytes(s.kpis.t3ActiveBytes)}, T3 空闲=${fmtBytes(s.kpis.t3IdleBytes)}, 外部计费进程=${fmtBytes(s.kpis.externalMeteredBytes)}`,
    `T3 冷启动: 总计 ${s.kpis.coldStartCount} 次，空闲违规 ${s.kpis.idleViolationCount} 次，熔断线程 ${s.trippedThreads.length} 个`,
    "说明: agy/claude 进程名可能包含用户在 T3 外部直接运行的独立 CLI，仅当存在近期 T3 空闲违规冷启动时才归因于 T3 后台偷跑。",
    "\nTop 域名:",
    ...s.topDomains
      .slice(0, 10)
      .map(
        (r) =>
          `- ${r.host} [${r.proxy}${r.metered ? ",计费" : ""}] 总计 ${fmtBytes(r.totalBytes)} (上 ${fmtBytes(r.uploadBytes)} / 下 ${fmtBytes(r.downloadBytes)}, ${r.connections} 连接, 进程: ${r.processes.join(",")})`,
      ),
    "\nTop 进程:",
    ...s.topProcesses
      .slice(0, 8)
      .map(
        (r) =>
          `- ${r.process} [${r.isT3 ? "T3" : "外部"}, ${r.proxy}] 总计 ${fmtBytes(r.totalBytes)} (${r.connections} 连接)`,
      ),
    "\n近期 T3 冷启动:",
    ...s.coldStarts
      .slice(0, 10)
      .map(
        (r) =>
          `- ${r.provider} reason=${r.reason} idle=${r.isIdle} whitelisted=${r.whitelisted} thread=${r.threadId ?? "-"} ${r.detail ?? ""}`,
      ),
  ].join("\n");

const make = Effect.fn("TrafficMonitorService.make")(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const defaultSocket =
    (yield* HostProcess.Platform) === "win32" ? "\\\\.\\pipe\\Sparkle\\mihomo" : "";
  const store = yield* Effect.acquireRelease(
    Effect.sync(() => new TrafficStore(NodePath.join(stateDir, "traffic.sqlite3"))),
    (db) =>
      Effect.sync(() => {
        registerTrafficMonitorHook(null);
        db.close();
      }),
  );

  const tracker = new MihomoDeltaTracker();
  const activeRuns = new Set<string>();
  const tripped = new Map<string, C.TrafficTrippedThread>();
  const cooldowns = new Map<string, number>();
  let idleSinceMs: number | null = yield* Clock.currentTimeMillis;
  let [connected, activeConns, lastPruneMs] = [false, 0, 0];
  let [lastSampleIso, collectorError]: [string | null, string | null] = [null, null];

  const readPolicy = (): TrafficMonitorPolicy => {
    const p = readContextPolicySync(stateDir).traffic;
    return !p.mihomoSocketPath && !p.mihomoUrl && defaultSocket
      ? { ...p, mihomoSocketPath: defaultSocket }
      : p;
  };
  const isIdle = () => activeRuns.size === 0;
  const canTrigger = (key: string, now: number, cd: number) => {
    const last = cooldowns.get(key);
    if (last !== undefined && now - last < cd) return false;
    cooldowns.set(key, now);
    return true;
  };

  const buildSnapshot = (wh: number, bm: number, now: number): C.TrafficSnapshot => {
    const p = readPolicy();
    const since = now - wh * 3_600_000;
    const budget = wh >= 24 ? p.dailyBudgetBytes * Math.max(1, wh / 24) : p.hourlyBudgetBytes * wh;
    return {
      generatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windowHours: wh,
      collector: {
        connected,
        endpoint: describeMihomoEndpoint(mihomoEp(p)),
        lastSampleAt: lastSampleIso,
        activeConnections: activeConns,
        error: collectorError,
      },
      idleState: {
        isIdle: isIdle(),
        activeRuns: activeRuns.size,
        idleSinceAt:
          idleSinceMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(idleSinceMs)),
      },
      policy: {
        enabled: p.enabled,
        meteredProxies: [...p.meteredProxies],
        hourlyBudgetBytes: p.hourlyBudgetBytes,
        dailyBudgetBytes: p.dailyBudgetBytes,
        domainSpikeBytes: p.domainSpikeBytes,
      },
      kpis: {
        ...store.queryWindowKpis(since, now),
        meteredBudgetBytes: budget,
        openAlertCount: store.countOpenAlerts(),
      },
      timeline: store.queryTimeline(since, now, bm),
      topDomains: store.queryTopDomains(since, now, 20),
      topProcesses: store.queryTopProcesses(since, now, 15),
      coldStarts: store.queryRecentColdStarts(since, 50),
      trippedThreads: [...tripped.values()].toSorted((a, b) => b.trippedAt - a.trippedAt),
      alerts: store.queryRecentAlerts(1),
    };
  };

  const runAuxReview = Effect.fn("TrafficMonitorService.runAuxReview")(function* (
    kind: C.TrafficAlertKind,
    reason: string,
    windowHours: number,
    severity: C.TrafficAlertSeverity,
    title: string,
    allowBark: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const [wh, bm] = resolveWindow(windowHours);
    const prompt = buildPrompt(
      reason,
      buildSnapshot(wh, bm, now),
      store.queryWindowKpis(now - 3_600_000, now),
    );
    const aux = yield* Effect.tryPromise({
      try: () =>
        completeAuxText(stateDir, {
          profile: "decision",
          system: DIAGNOSIS_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt }],
          maxTokens: 512,
        }),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(
      Effect.match({
        onFailure: (error) => ({ text: "", model: null as string | null, error }),
        onSuccess: ({ text, model }) => ({
          text,
          model: model as string | null,
          error: null as string | null,
        }),
      }),
    );

    // When aux diagnosis is unavailable, only circuit-breaker and idle-violation alerts still escalate to Bark.
    const parsed = aux.text
      ? parseAuxDiagnosisJson(aux.text, { title, summary: reason, severity })
      : {
          shouldNotify: kind === "circuit_breaker" || kind === "idle_violation",
          severity,
          title,
          summary: aux.error ? `${reason}（58597 暂不可用: ${aux.error}）` : reason,
          rootCause: reason,
          advice: [],
          barkSummary: reason,
        };
    const alert = store.recordAlert({
      createdAt: now,
      kind,
      ...parsed,
      notifiedAt: null,
      model: aux.model,
    });

    if (allowBark && parsed.shouldNotify) {
      const bark = readContextPolicySync(stateDir).notifications.bark;
      const target = bark.enabled ? parseBarkTarget(bark.url) : null;
      if (target) {
        const err = yield* Effect.tryPromise({
          try: () =>
            sendBarkNotification({
              target,
              payload: {
                title: `[流量预警] ${parsed.title}`,
                body: parsed.barkSummary,
                group: bark.group,
                level: parsed.severity === "critical" ? "timeSensitive" : "active",
              },
            }),
          catch: (e) => (e instanceof Error ? e.message : String(e)),
        }).pipe(Effect.match({ onFailure: (r) => r, onSuccess: () => null }));
        if (err === null) {
          store.markAlertNotified(alert.id, now);
          return { ...alert, notifiedAt: now };
        }
        yield* Effect.logWarning("traffic bark alert push failed", {
          alertId: alert.id,
          reason: err,
        });
      }
    }
    return alert;
  });

  const pollOnce = Effect.fn("TrafficMonitorService.pollOnce")(function* () {
    const p = readPolicy();
    if (!p.enabled) return;
    const ep = mihomoEp(p);
    if (!ep.socketPath && !ep.url) {
      connected = false;
      collectorError = "Mihomo endpoint not configured";
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    const res = yield* Effect.tryPromise({
      try: () => fetchMihomoConnections(ep),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(Effect.result);
    if (res._tag === "Failure") {
      connected = false;
      collectorError = res.failure;
      return;
    }
    connected = true;
    collectorError = null;
    lastSampleIso = DateTime.formatIso(DateTime.makeUnsafe(now));
    const ing = tracker.ingest(res.success, {
      nowMs: now,
      isIdle: isIdle(),
      meteredProxies: p.meteredProxies,
    });
    activeConns = ing.activeConnections;
    if (ing.deltas.length) store.recordTrafficDeltas(ing.deltas);
    if (now - lastPruneMs >= 21_600_000) {
      lastPruneMs = now;
      store.pruneOlderThan(now - p.retentionDays * 86_400_000);
    }
  });

  // Evaluates rules in priority order with early returns and per-key cooldowns so at most one aux review fires per 30s tick.
  const evaluateRules = Effect.fn("TrafficMonitorService.evaluateRules")(function* () {
    const p = readPolicy();
    if (!p.enabled) return;
    const now = yield* Clock.currentTimeMillis;
    const fire = (
      key: string,
      cd: number,
      kind: C.TrafficAlertKind,
      reason: string,
      wh: number,
      sev: C.TrafficAlertSeverity,
      title: string,
    ) =>
      canTrigger(key, now, cd)
        ? runAuxReview(kind, reason, wh, sev, title, true).pipe(Effect.asVoid)
        : Effect.void;

    const viols = store
      .queryRecentColdStarts(now - 600_000, 20)
      .filter((r) => r.isIdle && !r.whitelisted);
    if (viols.length) {
      const s = viols[0]!;
      return yield* fire(
        "idle_violation",
        Math.min(p.alertCooldownMs, 600_000),
        "idle_violation",
        `T3 空闲期间检测到 ${viols.length} 次非白名单后台冷启动（如 ${s.provider}/${s.reason}）`,
        1,
        "critical",
        "T3 空闲后台冷启动异常",
      );
    }
    const hourly = store.queryRecentMeteredBytes(now - 3_600_000);
    if (hourly >= p.hourlyBudgetBytes)
      return yield* fire(
        "budget_hourly",
        p.alertCooldownMs,
        "budget_hourly",
        `计费出口近 1 小时流量达 ${fmtBytes(hourly)}（阈值 ${fmtBytes(p.hourlyBudgetBytes)}）`,
        1,
        "warn",
        "计费出口小时流量超阈值",
      );
    const daily = store.queryRecentMeteredBytes(now - 86_400_000);
    if (
      shouldTriggerDailyBudgetReview({
        dailyMeteredBytes: daily,
        dailyBudgetBytes: p.dailyBudgetBytes,
        recentHourMeteredBytes: hourly,
        hourlyBudgetBytes: p.hourlyBudgetBytes,
      })
    )
      return yield* fire(
        "budget_daily",
        Math.max(p.alertCooldownMs * 6, 21_600_000),
        "budget_daily",
        `计费出口近 24 小时累计流量达 ${fmtBytes(daily)}（阈值 ${fmtBytes(p.dailyBudgetBytes)}）`,
        24,
        "warn",
        "计费出口日累计流量超阈值",
      );
    const spike = store.queryTopDomainSpike(now - 600_000);
    if (spike && spike.totalBytes >= p.domainSpikeBytes)
      yield* fire(
        `domain_spike:${spike.host}`,
        p.alertCooldownMs,
        "domain_spike",
        `域名 ${spike.host}（${spike.proxy}）10 分钟内突增 ${fmtBytes(spike.totalBytes)}`,
        1,
        "warn",
        `单域名流量尖峰: ${spike.host}`,
      );
  });

  // Invoked synchronously via `TrafficMonitorHook`; trips an in-memory per-thread breaker after repeated unwhitelisted idle cold starts.
  const recordColdStart = (i: ReportTrafficColdStartInput): void => {
    const p = readPolicy();
    if (!p.enabled) return;
    // oxlint-disable-next-line effecttsgo/global-date -- Synchronous hook callback invoked outside Effect context.
    const now = Date.now();
    const idle = isIdle();
    const whitelisted = !idle || WHITELISTED_REASONS.has(i.reason);
    store.recordColdStart({
      at: now,
      provider: i.provider,
      reason: i.reason,
      threadId: i.threadId ?? null,
      isIdle: idle,
      whitelisted,
      durationMs: i.durationMs ?? null,
      detail: i.detail ?? null,
    });
    if (!idle || whitelisted || !i.threadId) return;
    const count = store.queryIdleViolationsForThread(
      i.threadId,
      now - p.idleCircuitBreakerWindowMs,
    );
    if (count < p.idleCircuitBreakerCount || tripped.has(i.threadId)) return;
    const tag = `${i.provider}/${i.reason}`;
    tripped.set(i.threadId, { threadId: i.threadId, trippedAt: now, reason: tag, count });
    store.recordAlert({
      createdAt: now,
      kind: "circuit_breaker",
      severity: "critical",
      title: "已自动熔断空闲异常线程",
      summary: `线程 ${i.threadId} 在空闲状态下短时间内触发 ${count} 次 ${tag} 冷启动，已暂停其后台历史同步。`,
      rootCause: `空闲线程后台重复冷启动（${tag}）`,
      advice: ["在流量监控面板检查该线程的近期冷启动明细，确认不再循环后可手动解除熔断。"],
      shouldNotify: true,
      notifiedAt: null,
      model: null,
    });
  };

  const isThreadCircuitTripped = (threadId: string) => tripped.has(threadId);
  registerTrafficMonitorHook({ recordColdStart, isThreadCircuitTripped });

  const handleDomainEvent = Effect.fnUntraced(function* (ev: C.OrchestrationV2DomainEvent) {
    if (ev.type !== "run.updated") return;
    const { id: runId, status } = ev.payload;
    const wasIdle = activeRuns.size === 0;
    if (ACTIVE_RUN_STATUSES.has(status)) {
      const isNew = !activeRuns.has(runId);
      activeRuns.add(runId);
      idleSinceMs = null;
      if (isNew && status === "starting")
        recordColdStart({
          provider: String(ev.payload.providerInstanceId),
          reason: "turn",
          threadId: ev.threadId,
          detail: `run ${runId}`,
        });
    } else {
      activeRuns.delete(runId);
      if (!wasIdle && activeRuns.size === 0) idleSinceMs = yield* Clock.currentTimeMillis;
    }
  });

  const warn = (label: string) =>
    Effect.catchCause((cause: unknown) => Effect.logWarning(label, { cause }));
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, handleDomainEvent).pipe(
      warn("traffic monitor domain event stream stopped"),
    ),
  );
  yield* forkParked(
    pollOnce().pipe(
      warn("traffic monitor poll failed"),
      Effect.repeat(Schedule.spaced(Duration.millis(readPolicy().pollIntervalMs))),
    ),
  );
  yield* forkParked(
    Effect.sleep(Duration.seconds(30)).pipe(
      Effect.andThen(
        evaluateRules().pipe(
          warn("traffic monitor rule evaluation failed"),
          Effect.repeat(Schedule.spaced(Duration.seconds(30))),
        ),
      ),
    ),
  );

  return {
    getSnapshot: Effect.fn("TrafficMonitorService.getSnapshot")(function* (
      i: C.TrafficSnapshotInput,
    ) {
      const [wh, bm] = resolveWindow(i.windowHours);
      return buildSnapshot(wh, bm, yield* Clock.currentTimeMillis);
    }),
    diagnose: Effect.fn("TrafficMonitorService.diagnose")(function* (i: C.TrafficDiagnoseInput) {
      const [wh] = resolveWindow(i.windowHours);
      return yield* runAuxReview(
        "manual_diagnosis",
        `用户手动触发最近 ${wh} 小时流量深度诊断`,
        wh,
        "info",
        "58597 流量诊断报告",
        false,
      );
    }),
    acknowledgeAlerts: Effect.fn("TrafficMonitorService.acknowledgeAlerts")(function* (
      i: C.TrafficAcknowledgeAlertsInput,
    ) {
      return {
        acknowledgedCount: store.acknowledgeAlerts(i.alertId, yield* Clock.currentTimeMillis),
      };
    }),
    resetCircuitBreaker: Effect.fn("TrafficMonitorService.resetCircuitBreaker")(
      (i: C.TrafficResetCircuitBreakerInput) =>
        Effect.sync((): C.TrafficResetCircuitBreakerResult => {
          if (i.threadId) return { resetCount: tripped.delete(i.threadId) ? 1 : 0 };
          const resetCount = tripped.size;
          tripped.clear();
          return { resetCount };
        }),
    ),
    pollOnce,
    evaluateRules,
    recordColdStart,
    isThreadCircuitTripped,
  };
});

export class TrafficMonitorService extends Context.Service<
  TrafficMonitorService,
  Effect.Success<ReturnType<typeof make>>
>()("t3/traffic/TrafficMonitorService") {}
export const layer = Layer.effect(TrafficMonitorService, make());
