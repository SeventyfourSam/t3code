/**
 * Modal dashboard for the custom Mihomo traffic monitor, metered-proxy budgets, T3 cold-start
 * attribution, idle circuit-breaker resets, and on-demand LLM diagnosis (`routes/_chat.traffic.tsx`).
 * Reads `serverEnvironment.trafficSnapshot` and gates mutations via `AuthOrchestrationOperateScope`.
 */
import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type TrafficAlertRecord,
  type TrafficColdStartReason,
  type TrafficTimelineBucket,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ActivityIcon,
  BellIcon,
  BotIcon,
  CheckCheckIcon,
  CpuIcon,
  GlobeIcon,
  RadioIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { cn } from "~/lib/utils";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

const WINDOW_CHOICES = [1, 6, 24, 168] as const;
type WindowHoursChoice = (typeof WINDOW_CHOICES)[number];
const ALERT_VAR: Record<TrafficAlertRecord["severity"], "error" | "warning" | "info"> = {
  critical: "error",
  warn: "warning",
  info: "info",
};
const SERIES = [
  { key: "t3ActiveBytes", dot: "bg-primary", label: <T>T3 active</T> },
  { key: "externalMeteredBytes", dot: "bg-warning", label: <T>External metered</T> },
  { key: "t3IdleBytes", dot: "bg-destructive", label: <T>T3 idle</T> },
] as const;
const BAR_SERIES = [
  ["t3IdleBytes", "bg-destructive"],
  ["externalMeteredBytes", "bg-warning"],
  ["t3ActiveBytes", "bg-primary"],
] as const;
const ROW = "rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5";
const KPI_VAL = "font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums";

const pad2 = (n: number) => String(n).padStart(2, "0");
const bucketTotal = (b: TrafficTimelineBucket) =>
  b.t3ActiveBytes + b.externalMeteredBytes + b.t3IdleBytes + b.otherBytes;
const formatBytes = (b: number) => {
  if (!Number.isFinite(b) || b <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"] as const;
  let i = 0,
    v = b;
  while (v >= 1024 && i < 3) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? Math.round(v) : v.toFixed(i === 1 ? 1 : 2)} ${units[i]}`;
};
const formatEpoch = (ms: number, mode: "clock" | "short" | "bucketDay" | "bucketWeek") => {
  const d = new Date(ms),
    hh = pad2(d.getHours()),
    mm = pad2(d.getMinutes());
  if (mode === "clock") return `${hh}:${mm}:${pad2(d.getSeconds())}`;
  if (mode === "bucketDay") return `${hh}:${mm}`;
  const md = `${pad2(d.getMonth() + 1)}${mode === "short" ? "-" : "/"}${pad2(d.getDate())}`;
  return mode === "short" ? `${md} ${hh}:${mm}` : `${md} ${hh}:00`;
};
const reasonVar = (reason: TrafficColdStartReason, isIdle: boolean, whitelisted: boolean) =>
  isIdle && !whitelisted
    ? "error"
    : reason === "quota_renew"
      ? "info"
      : reason === "turn"
        ? "success"
        : "secondary";

const B = ({
  v,
  children,
}: {
  v: ComponentProps<typeof Badge>["variant"];
  children: ReactNode;
}) => (
  <Badge size="sm" variant={v}>
    {children}
  </Badge>
);

const KpiCard = (p: { title: ReactNode; right: ReactNode; children: ReactNode }) => (
  <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
    <div className="flex items-center justify-between text-xs text-muted-foreground">
      <span>{p.title}</span>
      {p.right}
    </div>
    {p.children}
  </div>
);

const PanelCard = (p: {
  icon?: ReactNode;
  title: ReactNode;
  right?: ReactNode;
  children: ReactNode;
}) => (
  <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        {p.icon}
        <span>{p.title}</span>
      </div>
      {p.right}
    </div>
    {p.children}
  </section>
);

const EmptyBox = ({ py = "py-8", children }: { py?: string; children: ReactNode }) => (
  <div className={cn(py, "text-center text-xs text-muted-foreground")}>{children}</div>
);

function RankingList(p: {
  empty: ReactNode;
  items: readonly {
    key: string;
    name: string;
    badges: ReactNode;
    totalBytes: number;
    barClass: string;
    detail: ReactNode;
  }[];
}) {
  if (!p.items.length) return <EmptyBox>{p.empty}</EmptyBox>;
  const maxBytes = p.items[0]?.totalBytes || 1;
  return (
    <div className="flex flex-col gap-1.5">
      {p.items.map((item) => (
        <div key={item.key} className={cn("flex flex-col gap-1", ROW)}>
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-foreground">{item.name}</span>
              {item.badges}
            </div>
            <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
              {formatBytes(item.totalBytes)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
              <div
                className={cn("h-full rounded-full", item.barClass)}
                style={{ width: `${Math.max(2, Math.round((item.totalBytes / maxBytes) * 100))}%` }}
              />
            </div>
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
              {item.detail}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

function TrafficTimeline({
  buckets,
  windowHours,
}: {
  buckets: readonly TrafficTimelineBucket[];
  windowHours: number;
}) {
  const gt = useGT();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const maxBytes = buckets.reduce((max, b) => Math.max(max, bucketTotal(b)), 1);
  const mode = windowHours <= 24 ? "bucketDay" : "bucketWeek";
  const hovered = hoveredIdx !== null ? (buckets[hoveredIdx] ?? null) : null;

  return (
    <PanelCard
      title={
        <div className="flex items-center gap-3">
          <span>
            <T>Traffic timeline</T>
          </span>
          <div className="flex flex-wrap items-center gap-2.5 font-normal text-muted-foreground">
            {SERIES.map((s) => (
              <span key={s.key} className="flex items-center gap-1">
                <span className={cn("size-2 rounded-full", s.dot)} />
                {s.label}
              </span>
            ))}
          </div>
        </div>
      }
      right={
        <div className="font-mono text-xs text-muted-foreground tabular-nums">
          {hovered ? (
            <span>
              {formatEpoch(hovered.bucketStartMs, mode)} · {formatBytes(bucketTotal(hovered))}
              {hovered.coldStarts > 0
                ? ` · ${gt`${{ count: hovered.coldStarts }} cold starts`}`
                : ""}
              {hovered.idleViolations > 0 ? ` (${hovered.idleViolations}!)` : ""}
            </span>
          ) : (
            <span>
              <T>
                Peak: <Var>{formatBytes(maxBytes)}</Var>
              </T>
            </span>
          )}
        </div>
      }
    >
      <div
        className="flex h-28 items-end gap-0.5 rounded-md border border-border/50 bg-background/40 px-2 pt-3 pb-1.5"
        onMouseLeave={() => setHoveredIdx(null)}
      >
        {buckets.map((b, i) => {
          const total = bucketTotal(b);
          const totalPct = total > 0 ? Math.max(4, Math.round((total / maxBytes) * 100)) : 0;
          return (
            <div
              key={b.bucketStartMs}
              className={cn(
                "flex h-full min-w-0 flex-1 flex-col justify-end rounded-xs transition-colors",
                hoveredIdx === i ? "bg-accent/50" : "hover:bg-accent/30",
              )}
              onMouseEnter={() => setHoveredIdx(i)}
            >
              {b.idleViolations > 0 && (
                <div className="mx-auto mb-0.5 size-1.5 rounded-full bg-destructive" />
              )}
              <div
                className="flex w-full flex-col justify-end overflow-hidden rounded-t-xs"
                style={{ height: `${totalPct}%` }}
              >
                {BAR_SERIES.map(([key, cls]) => {
                  const pct = total > 0 ? (b[key] / total) * 100 : 0;
                  return pct > 0 ? (
                    <div key={key} className={cn("w-full", cls)} style={{ height: `${pct}%` }} />
                  ) : null;
                })}
              </div>
            </div>
          );
        })}
      </div>
      {buckets.length >= 2 && (
        <div className="flex items-center justify-between font-mono text-xs text-muted-foreground tabular-nums">
          <span>{formatEpoch(buckets[0]!.bucketStartMs, mode)}</span>
          <span>{formatEpoch(buckets[Math.floor(buckets.length / 2)]!.bucketStartMs, mode)}</span>
          <span>{formatEpoch(buckets[buckets.length - 1]!.bucketStartMs, mode)}</span>
        </div>
      )}
    </PanelCard>
  );
}

export function TrafficPage() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const primaryEnvId = useAtomValue(primaryEnvironmentIdAtom);
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const [windowHours, setWindowHours] = useState<WindowHoursChoice>(24);
  const [rankingTab, setRankingTab] = useState<"domains" | "processes">("domains");
  const [busy, setBusy] = useState<"diagnose" | "ack" | "reset" | null>(null);

  // Falls back from user-picked environment to primary or first connected environment, gating reads
  // on `AuthDiagnosticsReadScope` and mutations on `AuthOrchestrationOperateScope`.
  const envEntries = [...presentations.entries()];
  const envId =
    (selectedEnvId && presentations.has(selectedEnvId) ? selectedEnvId : null) ??
    primaryEnvId ??
    envEntries[0]?.[0] ??
    null;
  const canRead = envId !== null && readEnvironmentScope(envId, AuthDiagnosticsReadScope);
  const canOperate = envId !== null && readEnvironmentScope(envId, AuthOrchestrationOperateScope);

  const query = useEnvironmentQuery(
    envId !== null && canRead
      ? serverEnvironment.trafficSnapshot({ environmentId: envId, input: { windowHours } })
      : null,
  );
  const snap = query.data;
  const refresh = query.refresh;
  const diagnose = useAtomCommand(serverEnvironment.diagnoseTraffic);
  const ackAlerts = useAtomCommand(serverEnvironment.acknowledgeTrafficAlerts);
  const resetBreaker = useAtomCommand(serverEnvironment.resetTrafficCircuitBreaker);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- poll traffic snapshot every 10s while the traffic monitor modal is open
  useEffect(() => {
    if (envId === null || !canRead) return;
    const timer = globalThis.setInterval(refresh, 10_000);
    return () => globalThis.clearInterval(timer);
  }, [envId, canRead, refresh]);

  const actBtn = (
    kind: "diagnose" | "ack" | "reset",
    fn: (id: EnvironmentId) => Promise<unknown>,
    children: ReactNode,
    opts?: { size?: "xs" | "sm"; variant?: "outline" | "ghost" | "destructive"; key?: string },
  ) => (
    <Button
      key={opts?.key}
      size={opts?.size ?? "xs"}
      variant={opts?.variant ?? "outline"}
      disabled={!canOperate || busy === kind}
      onClick={() => {
        if (envId === null || !canOperate || busy === kind) return;
        setBusy(kind);
        void fn(envId).finally(() => {
          setBusy((c) => (c === kind ? null : c));
          refresh();
        });
      }}
    >
      {children}
    </Button>
  );

  const windowLabels: Record<WindowHoursChoice, string> = {
    1: gt`1h`,
    6: gt`6h`,
    24: gt`24h`,
    168: gt`7d`,
  };
  const reasonLabels: Record<TrafficColdStartReason, string> = {
    turn: gt`Turn`,
    quota_renew: gt`Quota renew`,
    manual_refresh: gt`Manual refresh`,
    auth: gt`Auth`,
    history_sync: gt`History sync`,
    probe: gt`Probe`,
    title: gt`Title`,
    other: gt`Other`,
  };

  let body: ReactNode;
  if (!canRead) {
    body = (
      <div className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">
        <T>Diagnostics access is required to view traffic statistics.</T>
      </div>
    );
  } else if (!snap) {
    body = (
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {WINDOW_CHOICES.map((k) => (
            <Skeleton key={k} className="h-24" />
          ))}
        </div>
        <Skeleton className="h-40" />
        <div className="grid gap-4 lg:grid-cols-2">
          <Skeleton className="h-64" />
          <Skeleton className="h-64" />
        </div>
      </div>
    );
  } else {
    const { kpis, collector, trippedThreads, policy, timeline, coldStarts, alerts } = snap;
    const meteredPct =
      kpis.meteredBudgetBytes > 0
        ? Math.min(100, Math.round((kpis.meteredBytes / kpis.meteredBudgetBytes) * 100))
        : 0;
    const rankingItems =
      rankingTab === "domains"
        ? snap.topDomains.slice(0, 10).map((r) => ({
            key: `${r.host}:${r.proxy}`,
            name: r.host,
            badges: <B v={r.metered ? "warning" : "secondary"}>{r.proxy}</B>,
            totalBytes: r.totalBytes,
            barClass: r.metered ? "bg-warning" : "bg-primary",
            detail: (
              <>
                {gt`${{ count: r.connections }} conn`} · {r.processes.slice(0, 2).join(", ")}
              </>
            ),
          }))
        : snap.topProcesses.slice(0, 10).map((r) => ({
            key: `${r.process}:${r.proxy}`,
            name: r.process,
            badges: (
              <>
                <B v={r.isT3 ? "info" : "outline"}>{r.isT3 ? <T>T3</T> : <T>External</T>}</B>
                <B v={r.metered ? "warning" : "secondary"}>{r.proxy}</B>
              </>
            ),
            totalBytes: r.totalBytes,
            barClass: r.isT3 ? "bg-primary" : "bg-warning",
            detail: `↑ ${formatBytes(r.uploadBytes)} · ↓ ${formatBytes(r.downloadBytes)}`,
          }));

    body = (
      <>
        {trippedThreads.length > 0 && (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/8 px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-xs text-destructive-foreground">
              <ShieldAlertIcon className="size-4 shrink-0" />
              <span>
                <T>
                  Circuit breaker tripped for <Var>{trippedThreads.length}</Var> idle thread(s) to
                  prevent background cold-start loops.
                </T>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {trippedThreads.map((entry) =>
                actBtn(
                  "reset",
                  (environmentId) =>
                    resetBreaker({ environmentId, input: { threadId: entry.threadId } }),
                  <>
                    <RotateCcwIcon />
                    <span>{entry.threadId.slice(0, 8)}</span>
                  </>,
                  { key: entry.threadId },
                ),
              )}
              {trippedThreads.length > 1 &&
                actBtn(
                  "reset",
                  (environmentId) => resetBreaker({ environmentId, input: {} }),
                  <T>Reset all</T>,
                  { variant: "destructive" },
                )}
            </div>
          </section>
        )}
        {!collector.connected && collector.error && (
          <section className="rounded-lg border border-warning/40 bg-warning/8 px-3.5 py-2 text-xs text-warning-foreground">
            <T>
              Collector (<Var>{collector.endpoint}</Var>): <Var>{collector.error}</Var>
            </T>
          </section>
        )}
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiCard
            title={
              <T>
                Metered (<Var>{policy.meteredProxies.join("/") || "USB"}</Var>)
              </T>
            }
            right={<span className="font-mono text-xs tabular-nums">{meteredPct}%</span>}
          >
            <div className={KPI_VAL}>{formatBytes(kpis.meteredBytes)}</div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  "h-full rounded-full transition-all",
                  meteredPct >= 90
                    ? "bg-destructive"
                    : meteredPct >= 70
                      ? "bg-warning"
                      : "bg-primary",
                )}
                style={{ width: `${meteredPct}%` }}
              />
            </div>
            <div className="flex items-center justify-between font-mono text-xs text-muted-foreground tabular-nums">
              <span>
                ↑ {formatBytes(kpis.meteredUploadBytes)} · ↓{" "}
                {formatBytes(kpis.meteredDownloadBytes)}
              </span>
            </div>
          </KpiCard>
          <KpiCard
            title={<T>Traffic attribution</T>}
            right={<span className="font-mono tabular-nums">{formatBytes(kpis.totalBytes)}</span>}
          >
            <div className="flex flex-col gap-1 pt-0.5 text-xs">
              {SERIES.map((s) => (
                <div key={s.key} className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <span className={cn("size-2 rounded-full", s.dot)} />
                    {s.label}
                  </span>
                  <span className="font-mono font-medium text-foreground tabular-nums">
                    {formatBytes(kpis[s.key])}
                  </span>
                </div>
              ))}
            </div>
          </KpiCard>
          <KpiCard title={<T>T3 cold starts</T>} right={<ZapIcon className="size-3.5" />}>
            <div className="flex items-baseline gap-2">
              <span className={KPI_VAL}>{kpis.coldStartCount}</span>
              <B v={kpis.idleViolationCount > 0 ? "error" : "success"}>
                {kpis.idleViolationCount > 0 ? (
                  <T>
                    <Var>{kpis.idleViolationCount}</Var> idle violations
                  </T>
                ) : (
                  <T>0 idle violations</T>
                )}
              </B>
            </div>
            <div className="text-xs text-muted-foreground">
              <T>Strict 0-tolerance for non-whitelisted idle starts</T>
            </div>
          </KpiCard>
          <KpiCard title={<T>58597 alerts</T>} right={<BellIcon className="size-3.5" />}>
            <div className="flex items-baseline gap-2">
              <span className={KPI_VAL}>{kpis.openAlertCount}</span>
              <span className="text-xs text-muted-foreground">
                <T>open</T>
              </span>
            </div>
            <div className="text-xs text-muted-foreground">
              <T>
                Tripped breakers: <Var>{trippedThreads.length}</Var>
              </T>
            </div>
          </KpiCard>
        </section>

        <TrafficTimeline key={snap.windowHours} buckets={timeline} windowHours={snap.windowHours} />

        <section className="grid gap-4 lg:grid-cols-2">
          <PanelCard
            icon={
              rankingTab === "domains" ? (
                <GlobeIcon className="size-3.5 text-muted-foreground" />
              ) : (
                <CpuIcon className="size-3.5 text-muted-foreground" />
              )
            }
            title={rankingTab === "domains" ? <T>Top domains</T> : <T>Top processes</T>}
            right={
              <ToggleGroup
                size="sm"
                value={[rankingTab]}
                onValueChange={(v) => {
                  if (v[0] === "domains" || v[0] === "processes") setRankingTab(v[0]);
                }}
              >
                <Toggle value="domains">
                  <T>Domains</T>
                </Toggle>
                <Toggle value="processes">
                  <T>Processes</T>
                </Toggle>
              </ToggleGroup>
            }
          >
            <RankingList
              empty={
                rankingTab === "domains" ? (
                  <T>No domain traffic recorded in this window.</T>
                ) : (
                  <T>No process traffic recorded in this window.</T>
                )
              }
              items={rankingItems}
            />
          </PanelCard>
          <PanelCard
            icon={<ZapIcon className="size-3.5 text-muted-foreground" />}
            title={<T>Recent T3 cold starts</T>}
            right={
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {coldStarts.length}
              </span>
            }
          >
            {coldStarts.length === 0 ? (
              <EmptyBox>
                <T>No T3 cold starts recorded in this window.</T>
              </EmptyBox>
            ) : (
              <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1">
                {coldStarts.slice(0, 20).map((r) => (
                  <div
                    key={r.id}
                    className={cn("flex items-center justify-between gap-2 text-xs", ROW)}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                        {formatEpoch(r.at, "clock")}
                      </span>
                      <span className="shrink-0 font-medium text-foreground">{r.provider}</span>
                      <B v={reasonVar(r.reason, r.isIdle, r.whitelisted)}>
                        {reasonLabels[r.reason]}
                      </B>
                      {r.isIdle && !r.whitelisted && (
                        <B v="destructive">
                          <T>Idle violation</T>
                        </B>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 font-mono text-muted-foreground tabular-nums">
                      {r.threadId && (
                        <span className="max-w-24 truncate">{r.threadId.slice(0, 8)}</span>
                      )}
                      {r.durationMs !== null && <span>{r.durationMs}ms</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </PanelCard>
        </section>

        <PanelCard
          icon={<BotIcon className="size-3.5 text-primary" />}
          title={<T>58597 Analysis & Alert History</T>}
          right={
            kpis.openAlertCount > 0 &&
            actBtn(
              "ack",
              (environmentId) => ackAlerts({ environmentId, input: {} }),
              <>
                <CheckCheckIcon />
                <T>Acknowledge all</T>
              </>,
            )
          }
        >
          {alerts.length === 0 ? (
            <EmptyBox py="py-6">
              <T>
                No alerts or diagnosis reports yet. Click &ldquo;58597 Diagnose&rdquo; to run an
                on-demand review.
              </T>
            </EmptyBox>
          ) : (
            <div className="flex flex-col gap-2">
              {alerts.map((a) => (
                <div
                  key={a.id}
                  className={cn(
                    "flex flex-col gap-1.5 rounded-md border px-3 py-2.5 text-xs",
                    a.acknowledgedAt === null
                      ? "border-border bg-background/80"
                      : "border-border/50 bg-background/30 opacity-75",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <B v={ALERT_VAR[a.severity]}>{a.severity.toUpperCase()}</B>
                      <span className="font-medium text-foreground">{a.title}</span>
                      {a.notifiedAt !== null && (
                        <B v="info">
                          <T>Bark sent</T>
                        </B>
                      )}
                      {a.model && (
                        <span className="font-mono text-muted-foreground">{a.model}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {formatEpoch(a.createdAt, "short")}
                      </span>
                      {a.acknowledgedAt === null &&
                        actBtn(
                          "ack",
                          (environmentId) => ackAlerts({ environmentId, input: { alertId: a.id } }),
                          <T>Ack</T>,
                          { variant: "ghost" },
                        )}
                    </div>
                  </div>
                  <p className="text-foreground/90">{a.summary}</p>
                  {a.rootCause && a.rootCause !== a.summary && (
                    <p className="text-muted-foreground">
                      <T>
                        Root cause: <Var>{a.rootCause}</Var>
                      </T>
                    </p>
                  )}
                  {a.advice.length > 0 && (
                    <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                      {a.advice.map((tip) => (
                        <li key={tip}>{tip}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
        </PanelCard>
      </>
    );
  }

  return (
    <AppRouteModal label={gt`Traffic monitor`}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <ActivityIcon className="size-4 shrink-0 text-primary" />
            <h1 className="truncate text-sm font-semibold text-foreground">
              <T>Traffic Monitor</T>
            </h1>
            {snap && (
              <div className="flex flex-wrap items-center gap-1.5">
                <B v={snap.collector.connected ? "success" : "warning"}>
                  <RadioIcon />
                  {snap.collector.connected ? (
                    <T>
                      Mihomo connected (<Var>{snap.collector.activeConnections}</Var>)
                    </T>
                  ) : (
                    <T>Mihomo offline</T>
                  )}
                </B>
                <B v={snap.idleState.isIdle ? "secondary" : "info"}>
                  {snap.idleState.isIdle ? (
                    <T>T3 idle (0 runs)</T>
                  ) : (
                    <T>
                      T3 active (<Var>{snap.idleState.activeRuns}</Var> runs)
                    </T>
                  )}
                </B>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {envEntries.length > 1 && envId !== null && (
              <Select
                value={envId}
                onValueChange={(v) => v && setSelectedEnvId(v as EnvironmentId)}
              >
                <SelectTrigger size="sm" aria-label={gt`Environment`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {envEntries.map(([id, p]) => (
                    <SelectItem key={id} value={id}>
                      {p.entry.target.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            )}
            <ToggleGroup
              size="sm"
              value={[String(windowHours)]}
              onValueChange={(v) => {
                const next = Number(v[0]);
                if (WINDOW_CHOICES.includes(next as WindowHoursChoice))
                  setWindowHours(next as WindowHoursChoice);
              }}
            >
              {WINDOW_CHOICES.map((h) => (
                <Toggle key={h} value={String(h)}>
                  {windowLabels[h]}
                </Toggle>
              ))}
            </ToggleGroup>
            {actBtn(
              "diagnose",
              (environmentId) => diagnose({ environmentId, input: { windowHours } }),
              <>
                <BotIcon />
                {busy === "diagnose" ? <T>Analyzing...</T> : <T>58597 Diagnose</T>}
              </>,
              { size: "sm" },
            )}
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={gt`Refresh traffic data`}
              onClick={refresh}
            >
              <RefreshIcon refreshing={query.isPending} />
            </Button>
            <AppRouteModalClose />
          </div>
        </header>
        <ScrollArea className="min-h-0 flex-1">
          <WorkspacePageContainer className="flex flex-col gap-4 py-4">
            {body}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}
