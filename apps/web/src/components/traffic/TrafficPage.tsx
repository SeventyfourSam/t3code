import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type TrafficAlertRecord,
  type TrafficColdStartReason,
  type TrafficSnapshot,
  type TrafficTimelineBucket,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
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
import { useEffect, useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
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

const EMPTY_TRAFFIC_RESULT_ATOM = Atom.make<AsyncResult.AsyncResult<TrafficSnapshot, unknown>>(
  AsyncResult.initial(),
);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatBucketLabel(epochMs: number, windowHours: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (windowHours <= 24) return `${hh}:${mm}`;
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${m}/${d} ${hh}:00`;
}

function formatShortDateTime(epochMs: number): string {
  const date = new Date(epochMs);
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${m}-${d} ${hh}:${mm}`;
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

function alertSeverityVariant(
  severity: TrafficAlertRecord["severity"],
): "error" | "warning" | "info" {
  if (severity === "critical") return "error";
  if (severity === "warn") return "warning";
  return "info";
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

  const snapshotAtom =
    activeEnvironmentId !== null && canReadDiagnostics
      ? serverEnvironment.trafficSnapshot({
          environmentId: activeEnvironmentId,
          input: { windowHours },
        })
      : null;

  const snapshotResult = useAtomValue(snapshotAtom ?? EMPTY_TRAFFIC_RESULT_ATOM);
  const snapshot: TrafficSnapshot | null = AsyncResult.getOrElse(snapshotResult, () => null);
  const isRefreshing = snapshotResult.waiting;

  const diagnoseTraffic = useAtomCommand(serverEnvironment.diagnoseTraffic);
  const acknowledgeAlerts = useAtomCommand(serverEnvironment.acknowledgeTrafficAlerts);
  const resetCircuitBreaker = useAtomCommand(serverEnvironment.resetTrafficCircuitBreaker);

  const refreshSnapshot = () => {
    if (snapshotAtom !== null) {
      appAtomRegistry.refresh(snapshotAtom);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- poll traffic snapshot every 10s while the traffic monitor modal is open
  useEffect(() => {
    if (snapshotAtom === null) return;
    const timer = globalThis.setInterval(() => {
      appAtomRegistry.refresh(snapshotAtom);
    }, 10_000);
    return () => globalThis.clearInterval(timer);
  }, [snapshotAtom]);

  const handleDiagnose = () => {
    if (activeEnvironmentId === null || !canOperate || isDiagnosing) return;
    setIsDiagnosing(true);
    void diagnoseTraffic({
      environmentId: activeEnvironmentId,
      input: { windowHours },
    }).finally(() => {
      setIsDiagnosing(false);
      refreshSnapshot();
    });
  };

  const handleAcknowledge = (alertId?: number) => {
    if (activeEnvironmentId === null || !canOperate || isAcknowledging) return;
    setIsAcknowledging(true);
    void acknowledgeAlerts({
      environmentId: activeEnvironmentId,
      input: alertId === undefined ? {} : { alertId },
    }).finally(() => {
      setIsAcknowledging(false);
      refreshSnapshot();
    });
  };

  const handleResetBreaker = (threadId?: string) => {
    if (activeEnvironmentId === null || !canOperate || isResetting) return;
    setIsResetting(true);
    void resetCircuitBreaker({
      environmentId: activeEnvironmentId,
      input: threadId === undefined ? {} : { threadId },
    }).finally(() => {
      setIsResetting(false);
      refreshSnapshot();
    });
  };

  const windowLabel = (hours: WindowHoursChoice): string => {
    if (hours === 1) return gt("1h");
    if (hours === 6) return gt("6h");
    if (hours === 24) return gt("24h");
    return gt("7d");
  };

  const reasonLabel = (reason: TrafficColdStartReason): string => {
    switch (reason) {
      case "turn":
        return gt("Turn");
      case "quota_renew":
        return gt("Quota renew");
      case "manual_refresh":
        return gt("Manual refresh");
      case "auth":
        return gt("Auth");
      case "history_sync":
        return gt("History sync");
      case "probe":
        return gt("Probe");
      case "title":
        return gt("Title");
      case "other":
        return gt("Other");
    }
  };

  const meteredPercent =
    snapshot && snapshot.kpis.meteredBudgetBytes > 0
      ? Math.min(
          100,
          Math.round((snapshot.kpis.meteredBytes / snapshot.kpis.meteredBudgetBytes) * 100),
        )
      : 0;

  return (
    <AppRouteModal label={gt("Traffic monitor")}>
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
                <SelectTrigger size="sm" aria-label={gt("Environment")}>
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
                  {windowLabel(hours)}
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
              aria-label={gt("Refresh traffic data")}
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
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <span className="size-2 rounded-full bg-primary" />
                          <T>T3 active</T>
                        </span>
                        <span className="font-mono font-medium text-foreground tabular-nums">
                          {formatBytes(snapshot.kpis.t3ActiveBytes)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <span className="size-2 rounded-full bg-warning" />
                          <T>External metered</T>
                        </span>
                        <span className="font-mono font-medium text-foreground tabular-nums">
                          {formatBytes(snapshot.kpis.externalMeteredBytes)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <span className="size-2 rounded-full bg-destructive" />
                          <T>T3 idle</T>
                        </span>
                        <span className="font-mono font-medium text-foreground tabular-nums">
                          {formatBytes(snapshot.kpis.t3IdleBytes)}
                        </span>
                      </div>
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
                      snapshot.topDomains.length === 0 ? (
                        <div className="py-8 text-center text-xs text-muted-foreground">
                          <T>No domain traffic recorded in this window.</T>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-1.5">
                          {snapshot.topDomains.slice(0, 10).map((row) => {
                            const maxBytes = snapshot.topDomains[0]?.totalBytes || 1;
                            const pct = Math.max(2, Math.round((row.totalBytes / maxBytes) * 100));
                            return (
                              <div
                                key={`${row.host}:${row.proxy}`}
                                className="flex flex-col gap-1 rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5"
                              >
                                <div className="flex items-center justify-between gap-2 text-xs">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span className="truncate font-mono text-foreground">
                                      {row.host}
                                    </span>
                                    <Badge
                                      size="sm"
                                      variant={row.metered ? "warning" : "secondary"}
                                    >
                                      {row.proxy}
                                    </Badge>
                                  </div>
                                  <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
                                    {formatBytes(row.totalBytes)}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                                    <div
                                      className={cn(
                                        "h-full rounded-full",
                                        row.metered ? "bg-warning" : "bg-primary",
                                      )}
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                  <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                                    {gt("{count} conn", { count: row.connections })} ·{" "}
                                    {row.processes.slice(0, 2).join(", ")}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )
                    ) : snapshot.topProcesses.length === 0 ? (
                      <div className="py-8 text-center text-xs text-muted-foreground">
                        <T>No process traffic recorded in this window.</T>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {snapshot.topProcesses.slice(0, 10).map((row) => {
                          const maxBytes = snapshot.topProcesses[0]?.totalBytes || 1;
                          const pct = Math.max(2, Math.round((row.totalBytes / maxBytes) * 100));
                          return (
                            <div
                              key={`${row.process}:${row.proxy}`}
                              className="flex flex-col gap-1 rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5"
                            >
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="truncate font-mono text-foreground">
                                    {row.process}
                                  </span>
                                  <Badge size="sm" variant={row.isT3 ? "info" : "outline"}>
                                    {row.isT3 ? <T>T3</T> : <T>External</T>}
                                  </Badge>
                                  <Badge size="sm" variant={row.metered ? "warning" : "secondary"}>
                                    {row.proxy}
                                  </Badge>
                                </div>
                                <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
                                  {formatBytes(row.totalBytes)}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                                  <div
                                    className={cn(
                                      "h-full rounded-full",
                                      row.isT3 ? "bg-primary" : "bg-warning",
                                    )}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                                  ↑ {formatBytes(row.uploadBytes)} · ↓{" "}
                                  {formatBytes(row.downloadBytes)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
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
                                {reasonLabel(row.reason)}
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
                              <Badge size="sm" variant={alertSeverityVariant(alert.severity)}>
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
  const maxBytes = buckets.reduce((max, bucket) => {
    const total =
      bucket.t3ActiveBytes + bucket.externalMeteredBytes + bucket.t3IdleBytes + bucket.otherBytes;
    return total > max ? total : max;
  }, 1);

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
            <span className="flex items-center gap-1">
              <span className="size-2 rounded-full bg-primary" />
              <T>T3 active</T>
            </span>
            <span className="flex items-center gap-1">
              <span className="size-2 rounded-full bg-warning" />
              <T>External metered</T>
            </span>
            <span className="flex items-center gap-1">
              <span className="size-2 rounded-full bg-destructive" />
              <T>T3 idle</T>
            </span>
          </div>
        </div>
        <div className="font-mono text-muted-foreground tabular-nums">
          {hovered ? (
            <span>
              {formatBucketLabel(hovered.bucketStartMs, windowHours)} ·{" "}
              {formatBytes(
                hovered.t3ActiveBytes +
                  hovered.externalMeteredBytes +
                  hovered.t3IdleBytes +
                  hovered.otherBytes,
              )}
              {hovered.coldStarts > 0
                ? ` · ${gt("{count} cold starts", { count: hovered.coldStarts })}`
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
          const total =
            bucket.t3ActiveBytes +
            bucket.externalMeteredBytes +
            bucket.t3IdleBytes +
            bucket.otherBytes;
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
