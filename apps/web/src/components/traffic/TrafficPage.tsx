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
import { useEffect, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const WINDOW_CHOICES = [1, 6, 24, 168] as const;
type WindowHoursChoice = (typeof WINDOW_CHOICES)[number];

const ALERT_SEVERITY_VARIANT: Readonly<
  Record<TrafficAlertRecord["severity"], "error" | "warning" | "info">
> = {
  critical: "error",
  warn: "warning",
  info: "info",
};

const TRAFFIC_SERIES = [
  { key: "t3ActiveBytes", dotClass: "bg-primary", label: <T>T3 active</T> },
  { key: "externalMeteredBytes", dotClass: "bg-warning", label: <T>External metered</T> },
  { key: "t3IdleBytes", dotClass: "bg-destructive", label: <T>T3 idle</T> },
] as const;

const pad2 = (value: number) => String(value).padStart(2, "0");

const bucketTotalBytes = (bucket: TrafficTimelineBucket) =>
  bucket.t3ActiveBytes + bucket.externalMeteredBytes + bucket.t3IdleBytes + bucket.otherBytes;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatBucketLabel(epochMs: number, windowHours: number): string {
  const date = new Date(epochMs);
  const hh = pad2(date.getHours());
  if (windowHours <= 24) return `${hh}:${pad2(date.getMinutes())}`;
  return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${hh}:00`;
}

function formatShortDateTime(epochMs: number): string {
  const date = new Date(epochMs);
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function reasonBadgeVariant(
  reason: TrafficColdStartReason,
  isIdle: boolean,
  whitelisted: boolean,
): "error" | "success" | "info" | "secondary" {
  if (isIdle && !whitelisted) return "error";
  if (reason === "quota_renew") return "info";
  if (reason === "turn") return "success";
  return "secondary";
}

function TrafficRankingList(props: {
  readonly empty: ReactNode;
  readonly items: ReadonlyArray<{
    readonly key: string;
    readonly name: string;
    readonly badges: ReactNode;
    readonly totalBytes: number;
    readonly barClass: string;
    readonly detail: ReactNode;
  }>;
}) {
  if (props.items.length === 0) {
    return <div className="py-8 text-center text-xs text-muted-foreground">{props.empty}</div>;
  }
  const maxBytes = props.items[0]?.totalBytes || 1;
  return (
    <div className="flex flex-col gap-1.5">
      {props.items.map((item) => (
        <div
          key={item.key}
          className="flex flex-col gap-1 rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5"
        >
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

export function TrafficPage() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const [windowHours, setWindowHours] = useState<WindowHoursChoice>(24);
  const [rankingTab, setRankingTab] = useState<"domains" | "processes">("domains");
  const [hoveredBucketIndex, setHoveredBucketIndex] = useState<number | null>(null);
  const [isDiagnosing, setIsDiagnosing] = useState(false);
  const [isAcknowledging, setIsAcknowledging] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  const environmentEntries = [...presentations.entries()];
  const activeEnvironmentId =
    (selectedEnvId !== null && presentations.has(selectedEnvId) ? selectedEnvId : null) ??
    primaryEnvironmentId ??
    environmentEntries[0]?.[0] ??
    null;

  const canReadDiagnostics =
    activeEnvironmentId !== null &&
    readEnvironmentScope(activeEnvironmentId, AuthDiagnosticsReadScope);
  const canOperate =
    activeEnvironmentId !== null &&
    readEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope);

  const snapshotQuery = useEnvironmentQuery(
    activeEnvironmentId !== null && canReadDiagnostics
      ? serverEnvironment.trafficSnapshot({
          environmentId: activeEnvironmentId,
          input: { windowHours },
        })
      : null,
  );
  const snapshot = snapshotQuery.data;
  const isRefreshing = snapshotQuery.isPending;
  const refreshSnapshot = snapshotQuery.refresh;

  const diagnoseTraffic = useAtomCommand(serverEnvironment.diagnoseTraffic);
  const acknowledgeAlerts = useAtomCommand(serverEnvironment.acknowledgeTrafficAlerts);
  const resetCircuitBreaker = useAtomCommand(serverEnvironment.resetTrafficCircuitBreaker);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- poll traffic snapshot every 10s while the traffic monitor modal is open
  useEffect(() => {
    if (activeEnvironmentId === null || !canReadDiagnostics) return;
    const timer = globalThis.setInterval(refreshSnapshot, 10_000);
    return () => globalThis.clearInterval(timer);
  }, [activeEnvironmentId, canReadDiagnostics, refreshSnapshot]);

  const runAction = (
    busy: boolean,
    setBusy: (value: boolean) => void,
    run: (environmentId: EnvironmentId) => Promise<unknown>,
  ) => {
    if (activeEnvironmentId === null || !canOperate || busy) return;
    setBusy(true);
    void run(activeEnvironmentId).finally(() => {
      setBusy(false);
      refreshSnapshot();
    });
  };

  const handleDiagnose = () =>
    runAction(isDiagnosing, setIsDiagnosing, (environmentId) =>
      diagnoseTraffic({ environmentId, input: { windowHours } }),
    );

  const handleAcknowledge = (alertId?: number) =>
    runAction(isAcknowledging, setIsAcknowledging, (environmentId) =>
      acknowledgeAlerts({ environmentId, input: alertId === undefined ? {} : { alertId } }),
    );

  const handleResetBreaker = (threadId?: string) =>
    runAction(isResetting, setIsResetting, (environmentId) =>
      resetCircuitBreaker({ environmentId, input: threadId === undefined ? {} : { threadId } }),
    );

  const windowLabels: Readonly<Record<WindowHoursChoice, string>> = {
    1: gt`1h`,
    6: gt`6h`,
    24: gt`24h`,
    168: gt`7d`,
  };

  const reasonLabels: Readonly<Record<TrafficColdStartReason, string>> = {
    turn: gt`Turn`,
    quota_renew: gt`Quota renew`,
    manual_refresh: gt`Manual refresh`,
    auth: gt`Auth`,
    history_sync: gt`History sync`,
    probe: gt`Probe`,
    title: gt`Title`,
    other: gt`Other`,
  };

  const meteredPercent =
    snapshot && snapshot.kpis.meteredBudgetBytes > 0
      ? Math.min(
          100,
          Math.round((snapshot.kpis.meteredBytes / snapshot.kpis.meteredBudgetBytes) * 100),
        )
      : 0;

  return (
    <AppRouteModal label={gt`Traffic monitor`}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <ActivityIcon className="size-4 shrink-0 text-primary" />
            <h1 className="truncate text-sm font-semibold text-foreground">
              <T>Traffic Monitor</T>
            </h1>
            {snapshot ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge size="sm" variant={snapshot.collector.connected ? "success" : "warning"}>
                  <RadioIcon />
                  {snapshot.collector.connected ? (
                    <T>
                      Mihomo connected (<Var>{snapshot.collector.activeConnections}</Var>)
                    </T>
                  ) : (
                    <T>Mihomo offline</T>
                  )}
                </Badge>
                <Badge size="sm" variant={snapshot.idleState.isIdle ? "secondary" : "info"}>
                  {snapshot.idleState.isIdle ? (
                    <T>T3 idle (0 runs)</T>
                  ) : (
                    <T>
                      T3 active (<Var>{snapshot.idleState.activeRuns}</Var> runs)
                    </T>
                  )}
                </Badge>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {environmentEntries.length > 1 && activeEnvironmentId !== null ? (
              <Select
                value={activeEnvironmentId}
                onValueChange={(value) => {
                  if (value) setSelectedEnvId(value as EnvironmentId);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Environment`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {environmentEntries.map(([envId, presentation]) => (
                    <SelectItem key={envId} value={envId}>
                      {presentation.entry.target.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}

            <ToggleGroup
              size="sm"
              value={[String(windowHours)]}
              onValueChange={(values) => {
                const next = Number(values[0]);
                if (WINDOW_CHOICES.includes(next as WindowHoursChoice)) {
                  setWindowHours(next as WindowHoursChoice);
                  setHoveredBucketIndex(null);
                }
              }}
            >
              {WINDOW_CHOICES.map((hours) => (
                <Toggle key={hours} value={String(hours)}>
                  {windowLabels[hours]}
                </Toggle>
              ))}
            </ToggleGroup>

            <Button
              size="sm"
              variant="outline"
              disabled={!canOperate || isDiagnosing}
              onClick={handleDiagnose}
            >
              <BotIcon />
              {isDiagnosing ? <T>Analyzing...</T> : <T>58597 Diagnose</T>}
            </Button>

            <Button
              size="icon-sm"
              variant="outline"
              aria-label={gt`Refresh traffic data`}
              onClick={refreshSnapshot}
            >
              <RefreshIcon refreshing={isRefreshing} />
            </Button>

            <AppRouteModalClose />
          </div>
        </header>

        <ScrollArea className="min-h-0 flex-1">
          <WorkspacePageContainer className="flex flex-col gap-4 py-4">
            {!canReadDiagnostics ? (
              <div className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">
                <T>Diagnostics access is required to view traffic statistics.</T>
              </div>
            ) : snapshot === null ? (
              <TrafficSkeleton />
            ) : (
              <>
                {snapshot.trippedThreads.length > 0 ? (
                  <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/8 px-3.5 py-2.5">
                    <div className="flex items-center gap-2 text-xs text-destructive-foreground">
                      <ShieldAlertIcon className="size-4 shrink-0" />
                      <span>
                        <T>
                          Circuit breaker tripped for <Var>{snapshot.trippedThreads.length}</Var>{" "}
                          idle thread(s) to prevent background cold-start loops.
                        </T>
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {snapshot.trippedThreads.map((entry) => (
                        <Button
                          key={entry.threadId}
                          size="xs"
                          variant="outline"
                          disabled={!canOperate || isResetting}
                          onClick={() => handleResetBreaker(entry.threadId)}
                        >
                          <RotateCcwIcon />
                          <span>{entry.threadId.slice(0, 8)}</span>
                        </Button>
                      ))}
                      {snapshot.trippedThreads.length > 1 ? (
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={!canOperate || isResetting}
                          onClick={() => handleResetBreaker()}
                        >
                          <T>Reset all</T>
                        </Button>
                      ) : null}
                    </div>
                  </section>
                ) : null}

                {!snapshot.collector.connected && snapshot.collector.error ? (
                  <section className="rounded-lg border border-warning/40 bg-warning/8 px-3.5 py-2 text-xs text-warning-foreground">
                    <T>
                      Collector (<Var>{snapshot.collector.endpoint}</Var>):{" "}
                      <Var>{snapshot.collector.error}</Var>
                    </T>
                  </section>
                ) : null}

                <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        <T>
                          Metered (<Var>{snapshot.policy.meteredProxies.join("/") || "USB"}</Var>)
                        </T>
                      </span>
                      <span className="font-mono text-xs tabular-nums">{meteredPercent}%</span>
                    </div>
                    <div className="font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums">
                      {formatBytes(snapshot.kpis.meteredBytes)}
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-full rounded-full transition-all",
                          meteredPercent >= 90
                            ? "bg-destructive"
                            : meteredPercent >= 70
                              ? "bg-warning"
                              : "bg-primary",
                        )}
                        style={{ width: `${meteredPercent}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between font-mono text-xs text-muted-foreground tabular-nums">
                      <span>
                        ↑ {formatBytes(snapshot.kpis.meteredUploadBytes)} · ↓{" "}
                        {formatBytes(snapshot.kpis.meteredDownloadBytes)}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        <T>Traffic attribution</T>
                      </span>
                      <span className="font-mono tabular-nums">
                        {formatBytes(snapshot.kpis.totalBytes)}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1 pt-0.5 text-xs">
                      {TRAFFIC_SERIES.map((series) => (
                        <div key={series.key} className="flex items-center justify-between">
                          <span className="flex items-center gap-1.5 text-muted-foreground">
                            <span className={cn("size-2 rounded-full", series.dotClass)} />
                            {series.label}
                          </span>
                          <span className="font-mono font-medium text-foreground tabular-nums">
                            {formatBytes(snapshot.kpis[series.key])}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        <T>T3 cold starts</T>
                      </span>
                      <ZapIcon className="size-3.5" />
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums">
                        {snapshot.kpis.coldStartCount}
                      </span>
                      <Badge
                        size="sm"
                        variant={snapshot.kpis.idleViolationCount > 0 ? "error" : "success"}
                      >
                        {snapshot.kpis.idleViolationCount > 0 ? (
                          <T>
                            <Var>{snapshot.kpis.idleViolationCount}</Var> idle violations
                          </T>
                        ) : (
                          <T>0 idle violations</T>
                        )}
                      </Badge>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      <T>Strict 0-tolerance for non-whitelisted idle starts</T>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        <T>58597 alerts</T>
                      </span>
                      <BellIcon className="size-3.5" />
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums">
                        {snapshot.kpis.openAlertCount}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        <T>open</T>
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      <T>
                        Tripped breakers: <Var>{snapshot.trippedThreads.length}</Var>
                      </T>
                    </div>
                  </div>
                </section>

                <TrafficTimelineCard
                  buckets={snapshot.timeline}
                  windowHours={snapshot.windowHours}
                  hoveredIndex={hoveredBucketIndex}
                  onHoverIndex={setHoveredBucketIndex}
                />

                <section className="grid gap-4 lg:grid-cols-2">
                  <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        {rankingTab === "domains" ? (
                          <GlobeIcon className="size-3.5 text-muted-foreground" />
                        ) : (
                          <CpuIcon className="size-3.5 text-muted-foreground" />
                        )}
                        <span>
                          {rankingTab === "domains" ? <T>Top domains</T> : <T>Top processes</T>}
                        </span>
                      </div>
                      <ToggleGroup
                        size="sm"
                        value={[rankingTab]}
                        onValueChange={(values) => {
                          const next = values[0];
                          if (next === "domains" || next === "processes") {
                            setRankingTab(next);
                          }
                        }}
                      >
                        <Toggle value="domains">
                          <T>Domains</T>
                        </Toggle>
                        <Toggle value="processes">
                          <T>Processes</T>
                        </Toggle>
                      </ToggleGroup>
                    </div>

                    {rankingTab === "domains" ? (
                      <TrafficRankingList
                        empty={<T>No domain traffic recorded in this window.</T>}
                        items={snapshot.topDomains.slice(0, 10).map((row) => ({
                          key: `${row.host}:${row.proxy}`,
                          name: row.host,
                          badges: (
                            <Badge size="sm" variant={row.metered ? "warning" : "secondary"}>
                              {row.proxy}
                            </Badge>
                          ),
                          totalBytes: row.totalBytes,
                          barClass: row.metered ? "bg-warning" : "bg-primary",
                          detail: (
                            <>
                              {gt`${{ count: row.connections }} conn`} ·{" "}
                              {row.processes.slice(0, 2).join(", ")}
                            </>
                          ),
                        }))}
                      />
                    ) : (
                      <TrafficRankingList
                        empty={<T>No process traffic recorded in this window.</T>}
                        items={snapshot.topProcesses.slice(0, 10).map((row) => ({
                          key: `${row.process}:${row.proxy}`,
                          name: row.process,
                          badges: (
                            <>
                              <Badge size="sm" variant={row.isT3 ? "info" : "outline"}>
                                {row.isT3 ? <T>T3</T> : <T>External</T>}
                              </Badge>
                              <Badge size="sm" variant={row.metered ? "warning" : "secondary"}>
                                {row.proxy}
                              </Badge>
                            </>
                          ),
                          totalBytes: row.totalBytes,
                          barClass: row.isT3 ? "bg-primary" : "bg-warning",
                          detail: `↑ ${formatBytes(row.uploadBytes)} · ↓ ${formatBytes(row.downloadBytes)}`,
                        }))}
                      />
                    )}
                  </div>

                  <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <ZapIcon className="size-3.5 text-muted-foreground" />
                        <span>
                          <T>Recent T3 cold starts</T>
                        </span>
                      </div>
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {snapshot.coldStarts.length}
                      </span>
                    </div>

                    {snapshot.coldStarts.length === 0 ? (
                      <div className="py-8 text-center text-xs text-muted-foreground">
                        <T>No T3 cold starts recorded in this window.</T>
                      </div>
                    ) : (
                      <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1">
                        {snapshot.coldStarts.slice(0, 20).map((row) => (
                          <div
                            key={row.id}
                            className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5 text-xs"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                                {formatClockTime(row.at)}
                              </span>
                              <span className="shrink-0 font-medium text-foreground">
                                {row.provider}
                              </span>
                              <Badge
                                size="sm"
                                variant={reasonBadgeVariant(
                                  row.reason,
                                  row.isIdle,
                                  row.whitelisted,
                                )}
                              >
                                {reasonLabels[row.reason]}
                              </Badge>
                              {row.isIdle && !row.whitelisted ? (
                                <Badge size="sm" variant="destructive">
                                  <T>Idle violation</T>
                                </Badge>
                              ) : null}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5 font-mono text-muted-foreground tabular-nums">
                              {row.threadId ? (
                                <span className="max-w-24 truncate">
                                  {row.threadId.slice(0, 8)}
                                </span>
                              ) : null}
                              {row.durationMs !== null ? <span>{row.durationMs}ms</span> : null}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>

                <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <BotIcon className="size-3.5 text-primary" />
                      <span>
                        <T>58597 Analysis & Alert History</T>
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {snapshot.kpis.openAlertCount > 0 ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!canOperate || isAcknowledging}
                          onClick={() => handleAcknowledge()}
                        >
                          <CheckCheckIcon />
                          <T>Acknowledge all</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {snapshot.alerts.length === 0 ? (
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      <T>
                        No alerts or diagnosis reports yet. Click &ldquo;58597 Diagnose&rdquo; to
                        run an on-demand review.
                      </T>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {snapshot.alerts.map((alert) => (
                        <div
                          key={alert.id}
                          className={cn(
                            "flex flex-col gap-1.5 rounded-md border px-3 py-2.5 text-xs",
                            alert.acknowledgedAt === null
                              ? "border-border bg-background/80"
                              : "border-border/50 bg-background/30 opacity-75",
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge size="sm" variant={ALERT_SEVERITY_VARIANT[alert.severity]}>
                                {alert.severity.toUpperCase()}
                              </Badge>
                              <span className="font-medium text-foreground">{alert.title}</span>
                              {alert.notifiedAt !== null ? (
                                <Badge size="sm" variant="info">
                                  <T>Bark sent</T>
                                </Badge>
                              ) : null}
                              {alert.model ? (
                                <span className="font-mono text-muted-foreground">
                                  {alert.model}
                                </span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-muted-foreground tabular-nums">
                                {formatShortDateTime(alert.createdAt)}
                              </span>
                              {alert.acknowledgedAt === null ? (
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  disabled={!canOperate || isAcknowledging}
                                  onClick={() => handleAcknowledge(alert.id)}
                                >
                                  <T>Ack</T>
                                </Button>
                              ) : null}
                            </div>
                          </div>
                          <p className="text-foreground/90">{alert.summary}</p>
                          {alert.rootCause && alert.rootCause !== alert.summary ? (
                            <p className="text-muted-foreground">
                              <T>
                                Root cause: <Var>{alert.rootCause}</Var>
                              </T>
                            </p>
                          ) : null}
                          {alert.advice.length > 0 ? (
                            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                              {alert.advice.map((tip) => (
                                <li key={tip}>{tip}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

function TrafficTimelineCard({
  buckets,
  windowHours,
  hoveredIndex,
  onHoverIndex,
}: {
  readonly buckets: ReadonlyArray<TrafficTimelineBucket>;
  readonly windowHours: number;
  readonly hoveredIndex: number | null;
  readonly onHoverIndex: (index: number | null) => void;
}) {
  const gt = useGT();
  const maxBytes = buckets.reduce((max, bucket) => Math.max(max, bucketTotalBytes(bucket)), 1);

  const hovered =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < buckets.length
      ? buckets[hoveredIndex]
      : null;

  return (
    <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-3">
          <span className="font-medium text-foreground">
            <T>Traffic timeline</T>
          </span>
          <div className="flex flex-wrap items-center gap-2.5 text-muted-foreground">
            {TRAFFIC_SERIES.map((series) => (
              <span key={series.key} className="flex items-center gap-1">
                <span className={cn("size-2 rounded-full", series.dotClass)} />
                {series.label}
              </span>
            ))}
          </div>
        </div>
        <div className="font-mono text-muted-foreground tabular-nums">
          {hovered ? (
            <span>
              {formatBucketLabel(hovered.bucketStartMs, windowHours)} ·{" "}
              {formatBytes(bucketTotalBytes(hovered))}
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
      </div>

      <div
        className="flex h-28 items-end gap-0.5 rounded-md border border-border/50 bg-background/40 px-2 pt-3 pb-1.5"
        onMouseLeave={() => onHoverIndex(null)}
      >
        {buckets.map((bucket, index) => {
          const total = bucketTotalBytes(bucket);
          const totalPct = total > 0 ? Math.max(4, Math.round((total / maxBytes) * 100)) : 0;
          const activePct = total > 0 ? (bucket.t3ActiveBytes / total) * 100 : 0;
          const externalPct = total > 0 ? (bucket.externalMeteredBytes / total) * 100 : 0;
          const idlePct = total > 0 ? (bucket.t3IdleBytes / total) * 100 : 0;
          return (
            <div
              key={bucket.bucketStartMs}
              className={cn(
                "flex h-full min-w-0 flex-1 flex-col justify-end rounded-xs transition-colors",
                hoveredIndex === index ? "bg-accent/50" : "hover:bg-accent/30",
              )}
              onMouseEnter={() => onHoverIndex(index)}
            >
              {bucket.idleViolations > 0 ? (
                <div className="mx-auto mb-0.5 size-1.5 rounded-full bg-destructive" />
              ) : null}
              <div
                className="flex w-full flex-col justify-end overflow-hidden rounded-t-xs"
                style={{ height: `${totalPct}%` }}
              >
                {idlePct > 0 ? (
                  <div className="w-full bg-destructive" style={{ height: `${idlePct}%` }} />
                ) : null}
                {externalPct > 0 ? (
                  <div className="w-full bg-warning" style={{ height: `${externalPct}%` }} />
                ) : null}
                {activePct > 0 ? (
                  <div className="w-full bg-primary" style={{ height: `${activePct}%` }} />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {buckets.length >= 2 ? (
        <div className="flex items-center justify-between font-mono text-xs text-muted-foreground tabular-nums">
          <span>{formatBucketLabel(buckets[0]!.bucketStartMs, windowHours)}</span>
          <span>
            {formatBucketLabel(buckets[Math.floor(buckets.length / 2)]!.bucketStartMs, windowHours)}
          </span>
          <span>{formatBucketLabel(buckets[buckets.length - 1]!.bucketStartMs, windowHours)}</span>
        </div>
      ) : null}
    </section>
  );
}

function TrafficSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-40" />
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-64" />
        <Skeleton className="h-64" />
      </div>
    </div>
  );
}
