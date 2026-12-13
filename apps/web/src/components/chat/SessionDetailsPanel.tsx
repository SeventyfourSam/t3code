import type {
  EnvironmentId,
  OrchestrationV2ContextFileEntry,
  OrchestrationV2ContextSegmentKey,
  OrchestrationV2ThreadSessionCoreMetrics,
  ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  DatabaseIcon,
  FileTextIcon,
  LayersIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatFullTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { formatSessionBytes as formatBytes } from "./sessionStorageFormat";

function formatRunRange(first: number | null, last: number | null): string | null {
  if (first === null && last === null) return null;
  if (first !== null && last !== null && first !== last) return `${first}-${last}`;
  return String(first ?? last);
}

function formatCompactTokens(tokens: number): string {
  const abs = Math.abs(tokens);
  const sign = tokens < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}K`;
  return `${sign}${abs}`;
}

function formatSignedTokens(delta: number): string {
  if (delta === 0) return "0";
  return delta > 0 ? `+${formatCompactTokens(delta)}` : formatCompactTokens(delta);
}

function driverLabel(driver: string): string {
  switch (driver) {
    case "claudeAgent":
      return "Claude";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "cursor":
      return "Cursor";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    case "muse":
      return "Muse Code";
    case "grok":
      return "Grok";
    case "kiro":
      return "Kiro";
    case "fx":
      return "fx";
    default:
      return driver;
  }
}

const SEGMENT_BAR_CLASS: Readonly<Record<OrchestrationV2ContextSegmentKey, string>> = {
  base_overhead: "bg-muted-foreground/60",
  tool_outputs: "bg-warning",
  tool_calls: "bg-info",
  reasoning: "bg-primary",
  conversation: "bg-success",
  other: "bg-border",
};

interface PrunedCoresSummary {
  readonly count: number;
  readonly freedNativeBytes: number;
  readonly compactionCount: number;
  readonly firstRunOrdinal: number | null;
  readonly lastRunOrdinal: number | null;
  readonly latestPrunedAtIso: string | null;
}

function summarizePrunedCores(
  prunedCores: ReadonlyArray<OrchestrationV2ThreadSessionCoreMetrics>,
): PrunedCoresSummary | null {
  if (prunedCores.length === 0) return null;
  let freedNativeBytes = 0;
  let compactionCount = 0;
  let firstRunOrdinal: number | null = null;
  let lastRunOrdinal: number | null = null;
  let latestPrunedMs = -1;
  let latestPrunedAtIso: string | null = null;

  for (const core of prunedCores) {
    freedNativeBytes += core.freedNativeBytes ?? 0;
    compactionCount += core.compactionCount;
    if (core.firstRunOrdinal !== null) {
      firstRunOrdinal =
        firstRunOrdinal === null
          ? core.firstRunOrdinal
          : Math.min(firstRunOrdinal, core.firstRunOrdinal);
    }
    if (core.lastRunOrdinal !== null) {
      lastRunOrdinal =
        lastRunOrdinal === null
          ? core.lastRunOrdinal
          : Math.max(lastRunOrdinal, core.lastRunOrdinal);
    }
    if (core.nativeHistoryPrunedAt !== null) {
      const ms = DateTime.toEpochMillis(core.nativeHistoryPrunedAt);
      if (ms > latestPrunedMs) {
        latestPrunedMs = ms;
        latestPrunedAtIso = DateTime.formatIso(core.nativeHistoryPrunedAt);
      }
    }
  }

  return {
    count: prunedCores.length,
    freedNativeBytes,
    compactionCount,
    firstRunOrdinal,
    lastRunOrdinal,
    latestPrunedAtIso,
  };
}

export function SessionDetailsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [togglingRollover, setTogglingRollover] = useState(false);

  const metricsQuery = useEnvironmentQuery(
    props.visible
      ? orchestrationEnvironment.threadSessionMetrics({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );

  const contextQuery = useEnvironmentQuery(
    props.visible
      ? orchestrationEnvironment.threadContextDetails({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );

  const runReanalyze = useAtomCommand(orchestrationEnvironment.reanalyzeThreadContextFiles);
  const runSetPendingRollover = useAtomCommand(orchestrationEnvironment.setThreadPendingRollover);
  const canToggleRollover = useAtomValue(
    orchestrationEnvironment.setThreadPendingRollover.permissionAtom(props.environmentId),
  );

  const metrics = metricsQuery.data;
  const contextDetails = contextQuery.data;
  const auditRunning = contextDetails?.audit.status === "running";
  const refreshContext = contextQuery.refresh;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polling timer while background 58597 file audit is running.
  useEffect(() => {
    if (!props.visible || !auditRunning) return;
    const timer = window.setInterval(() => {
      refreshContext();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [props.visible, auditRunning, refreshContext]);

  const handleCopy = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1_500);
  };

  const handleRefreshAll = () => {
    metricsQuery.refresh();
    contextQuery.refresh();
  };

  const handleToggleRollover = () => {
    if (!metrics) return;
    setTogglingRollover(true);
    void runSetPendingRollover({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        pendingRollover: !metrics.pendingRollover,
      },
    })
      .catch(() => undefined)
      .finally(() => {
        setTogglingRollover(false);
        metricsQuery.refresh();
      });
  };

  const handleReanalyze = () => {
    setReanalyzing(true);
    void runReanalyze({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, forceAudit: true },
    })
      .catch(() => undefined)
      .finally(() => {
        setReanalyzing(false);
        contextQuery.refresh();
      });
  };

  const segmentLabel = (key: OrchestrationV2ContextSegmentKey): string => {
    switch (key) {
      case "base_overhead":
        return gt("Base & rules");
      case "tool_outputs":
        return gt("Tool outputs");
      case "tool_calls":
        return gt("Tool calls");
      case "reasoning":
        return gt("Reasoning");
      case "conversation":
        return gt("Conversation");
      case "other":
        return gt("Other");
    }
  };

  const renderCoreStatusBadge = (core: OrchestrationV2ThreadSessionCoreMetrics) => {
    switch (core.status) {
      case "active":
        return (
          <Badge variant="success" size="sm">
            {gt("Active")}
          </Badge>
        );
      case "hot_retained":
        return (
          <Badge variant="info" size="sm">
            {core.rollbackable ? gt("Hot zone · Rollbackable") : gt("Hot zone")}
          </Badge>
        );
      case "retired":
        return (
          <Badge variant="secondary" size="sm">
            {gt("Retired")}
          </Badge>
        );
      case "pruned":
        return (
          <Badge variant="outline" size="sm">
            {gt("Native pruned")}
          </Badge>
        );
    }
  };

  const renderFileHealthBadge = (file: OrchestrationV2ContextFileEntry) => {
    if (file.health === "bloat") {
      return (
        <Badge variant="warning" size="sm">
          {gt("Bloated")}
        </Badge>
      );
    }
    if (file.health === "warn") {
      return (
        <Badge variant="secondary" size="sm">
          {gt("Large")}
        </Badge>
      );
    }
    return null;
  };

  const renderFileRow = (file: OrchestrationV2ContextFileEntry) => (
    <div
      key={file.path}
      className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2 py-1"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <SharedTooltipTrigger
          label={file.path}
          render={<span className="truncate font-mono text-2xs text-foreground" />}
        >
          {file.displayName}
        </SharedTooltipTrigger>
        {file.isUpstreamRepo ? (
          <Badge variant="outline" size="sm">
            {gt("Upstream")}
          </Badge>
        ) : null}
        {renderFileHealthBadge(file)}
      </div>
      <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
        {formatBytes(file.bytes)} · {gt("{lines}L", { lines: file.lines })} · ~
        {formatCompactTokens(file.estimatedTokens)}
      </span>
    </div>
  );

  const buildCopyableAdvice = (): string => {
    if (!contextDetails) return "";
    const { audit } = contextDetails;
    const lines: Array<string> = [];
    if (audit.globalSummary) lines.push(`全局：${audit.globalSummary}`);
    if (audit.projectSummary) lines.push(`项目：${audit.projectSummary}`);
    for (const s of audit.suggestions) {
      const savings = s.estimatedSavings ? `（${s.estimatedSavings}）` : "";
      lines.push(
        `- [${s.scope === "global" ? "全局" : "项目"}] ${s.file}: ${s.action} - ${s.reason}${savings}`,
      );
    }
    return lines.join("\n");
  };

  const qaPct =
    metrics && metrics.sqlite.totalBytes > 0
      ? Math.max(
          4,
          Math.min(96, Math.round((metrics.sqlite.qaBytes / metrics.sqlite.totalBytes) * 100)),
        )
      : 0;

  const liveCores = metrics?.cores.filter((core) => core.status !== "pruned") ?? [];
  const prunedSummary = metrics
    ? summarizePrunedCores(metrics.cores.filter((core) => core.status === "pruned"))
    : null;

  const isRefreshing = metricsQuery.isPending || contextQuery.isPending;

  const ctx = contextDetails?.context ?? null;
  const ctxPct =
    ctx && ctx.maxTokens && ctx.maxTokens > 0
      ? Math.min(100, Math.round((ctx.usedTokens / ctx.maxTokens) * 1000) / 10)
      : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <h3 className="truncate text-xs font-semibold text-foreground">
            {gt("Session details")}
          </h3>
          {metrics?.pendingRollover ? (
            <Badge variant="warning" size="sm">
              {gt("Rollover on next turn")}
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {canToggleRollover &&
          metrics?.rolloverEnabled &&
          (metrics.totals.activeCoreCount ?? 0) > 0 ? (
            <Button
              size="xs"
              variant={metrics.pendingRollover ? "secondary" : "outline"}
              disabled={togglingRollover}
              onClick={handleToggleRollover}
            >
              {metrics.pendingRollover ? gt("Cancel rollover") : gt("Rollover next turn")}
            </Button>
          ) : null}
          <Button size="xs" variant="outline" disabled={isRefreshing} onClick={handleRefreshAll}>
            <RefreshCwIcon className={cn("size-3", isRefreshing && "animate-spin")} aria-hidden />
            {gt("Refresh")}
          </Button>
        </div>
      </div>

      <ScrollArea scrollFade className="min-h-0 flex-1">
        <div className="flex flex-col gap-3 p-2.5 text-xs">
          {/* 1. Current Context Composition */}
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <LayersIcon className="size-3" aria-hidden />
                {gt("Current context")}
              </span>
              {ctx ? (
                <span className="font-mono tabular-nums text-foreground">
                  {ctx.maxTokens
                    ? `${formatCompactTokens(ctx.usedTokens)} / ${formatCompactTokens(ctx.maxTokens)}${ctxPct !== null ? ` (${ctxPct}%)` : ""}`
                    : `${formatCompactTokens(ctx.usedTokens)} tok`}
                </span>
              ) : null}
            </div>

            {contextQuery.error && !contextDetails ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-2xs text-destructive-foreground">
                {contextQuery.error}
              </div>
            ) : !ctx && contextQuery.isPending ? (
              <div className="rounded-lg border border-border bg-secondary/30 p-2.5 text-center text-2xs text-muted-foreground">
                {gt("Inspecting context composition...")}
              </div>
            ) : ctx ? (
              <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/30 p-2">
                {/* Summary line */}
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
                  <span>
                    {ctx.driver
                      ? ctx.model
                        ? `${driverLabel(ctx.driver)} · ${ctx.model}`
                        : driverLabel(ctx.driver)
                      : gt("Active core")}
                  </span>
                  <div className="flex items-center gap-2 font-mono">
                    {ctx.cacheHitPct !== null ? (
                      <span>{gt("Cache {pct}%", { pct: ctx.cacheHitPct })}</span>
                    ) : null}
                    {ctx.avgDeltaPerStep !== null ? (
                      <span>
                        {gt("Avg {delta}/step", {
                          delta: formatSignedTokens(ctx.avgDeltaPerStep),
                        })}
                      </span>
                    ) : null}
                  </div>
                </div>

                {/* Stacked composition bar */}
                {ctx.segments.length > 0 ? (
                  <>
                    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                      {ctx.segments.map((seg) => (
                        <div
                          key={seg.key}
                          className={cn("h-full", SEGMENT_BAR_CLASS[seg.key])}
                          style={{ width: `${Math.max(2, seg.sharePct)}%` }}
                        />
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-2xs">
                      {ctx.segments.map((seg) => (
                        <div key={seg.key} className="flex items-center justify-between gap-1.5">
                          <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
                            <span
                              aria-hidden
                              className={cn(
                                "size-1.5 shrink-0 rounded-xs",
                                SEGMENT_BAR_CLASS[seg.key],
                              )}
                            />
                            <span className="truncate">{segmentLabel(seg.key)}</span>
                          </span>
                          <span className="shrink-0 font-mono tabular-nums text-foreground">
                            {formatCompactTokens(seg.tokens)} ({seg.sharePct}%)
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <span className="text-2xs text-muted-foreground">
                    {gt("No active context tokens recorded yet.")}
                  </span>
                )}

                {/* Top consuming tools */}
                {ctx.topTools.length > 0 ? (
                  <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
                    <span className="text-2xs text-muted-foreground">{gt("Top tools")}</span>
                    <div className="flex flex-wrap gap-1">
                      {ctx.topTools.map((tool) => (
                        <span
                          key={tool.toolName}
                          className="inline-flex items-center gap-1 rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-2xs tabular-nums text-foreground"
                        >
                          <span className="max-w-28 truncate">{tool.toolName}</span>
                          <span className="text-muted-foreground">
                            {tool.calls}× · {formatCompactTokens(tool.tokens)}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Recent per-step growth */}
                {ctx.recentGrowth.length > 1 ? (
                  <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
                    <div className="flex items-center justify-between text-2xs text-muted-foreground">
                      <span>{gt("Recent step growth")}</span>
                      <span className="font-mono tabular-nums">
                        {gt("{count} steps", { count: ctx.stepCount })}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {ctx.recentGrowth.map((step) => (
                        <SharedTooltipTrigger
                          key={step.stepIndex}
                          label={gt("Step #{step}: {total} tok", {
                            step: step.stepIndex,
                            total: formatCompactTokens(step.inputTokens),
                          })}
                          render={
                            <span
                              className={cn(
                                "inline-flex cursor-default items-center gap-1 rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-2xs tabular-nums",
                                step.deltaTokens >= 5_000
                                  ? "border-warning/50 text-warning-foreground"
                                  : step.deltaTokens < 0
                                    ? "border-success/50 text-success-foreground"
                                    : "text-muted-foreground",
                              )}
                            />
                          }
                        >
                          <span>#{step.stepIndex}</span>
                          <span>{formatSignedTokens(step.deltaTokens)}</span>
                        </SharedTooltipTrigger>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          {/* 2. Global & Project Rules / Memory Files + 58597 Advice */}
          {contextDetails ? (
            <section className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <FileTextIcon className="size-3" aria-hidden />
                  {gt("Rules & memory files")}
                </span>
                <span className="font-mono tabular-nums">
                  {gt("Injected ~{tokens}", {
                    tokens: formatCompactTokens(
                      contextDetails.files.globalInjectedTokens +
                        contextDetails.files.projectInjectedTokens,
                    ),
                  })}
                </span>
              </div>

              <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/30 p-2">
                {/* Global files */}
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between text-2xs text-muted-foreground">
                    <span className="font-medium text-foreground">{gt("Global")}</span>
                    <span className="font-mono tabular-nums">
                      {formatBytes(contextDetails.files.globalTotalBytes)} · ~
                      {formatCompactTokens(contextDetails.files.globalInjectedTokens)} tok
                    </span>
                  </div>
                  {contextDetails.files.globalFiles.length === 0 ? (
                    <span className="text-2xs text-muted-foreground">
                      {gt("No global CLAUDE.md / AGENTS.md / GEMINI.md found.")}
                    </span>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {contextDetails.files.globalFiles.map(renderFileRow)}
                    </div>
                  )}
                </div>

                {/* Project files */}
                <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
                  <div className="flex items-center justify-between text-2xs text-muted-foreground">
                    <span className="font-medium text-foreground">{gt("Project")}</span>
                    <span className="font-mono tabular-nums">
                      {formatBytes(contextDetails.files.projectTotalBytes)}
                      {contextDetails.files.memoryTopicCount > 0
                        ? ` · ${gt("{count} memory docs", { count: contextDetails.files.memoryTopicCount })}`
                        : ""}
                    </span>
                  </div>
                  {contextDetails.files.projectFiles.length === 0 ? (
                    <span className="text-2xs text-muted-foreground">
                      {gt("No project AGENTS.md / CLAUDE.md / MEMORY.md found.")}
                    </span>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {contextDetails.files.projectFiles.map(renderFileRow)}
                    </div>
                  )}
                </div>

                {/* 58597 Summary & Suggestions */}
                <div className="flex flex-col gap-1.5 border-t border-border/60 pt-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <BotIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="text-2xs font-medium text-foreground">
                        {gt("Aux model advice")}
                      </span>
                      {contextDetails.audit.status === "running" ? (
                        <Badge variant="info" size="sm">
                          {gt("Analyzing...")}
                        </Badge>
                      ) : contextDetails.audit.status === "error" ? (
                        <Badge variant="warning" size="sm">
                          {gt("Failed")}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {contextDetails.audit.suggestions.length > 0 ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => handleCopy("audit-advice", buildCopyableAdvice())}
                        >
                          {copiedKey === "audit-advice" ? (
                            <>
                              <CheckIcon className="size-3" aria-hidden />
                              {gt("Copied")}
                            </>
                          ) : (
                            <>
                              <CopyIcon className="size-3" aria-hidden />
                              {gt("Copy")}
                            </>
                          )}
                        </Button>
                      ) : null}
                      {contextDetails.audit.status !== "idle" ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={reanalyzing || contextDetails.audit.status === "running"}
                          onClick={handleReanalyze}
                        >
                          <RefreshCwIcon
                            className={cn(
                              "size-3",
                              (reanalyzing || contextDetails.audit.status === "running") &&
                                "animate-spin",
                            )}
                            aria-hidden
                          />
                          {gt("Re-analyze")}
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {contextDetails.audit.error ? (
                    <div className="text-2xs text-warning-foreground">
                      {contextDetails.audit.error}
                    </div>
                  ) : null}

                  {contextDetails.audit.globalSummary || contextDetails.audit.projectSummary ? (
                    <div className="flex flex-col gap-1 text-2xs leading-relaxed text-muted-foreground">
                      {contextDetails.audit.globalSummary ? (
                        <div>
                          <span className="font-medium text-foreground">{gt("Global")}: </span>
                          {contextDetails.audit.globalSummary}
                        </div>
                      ) : null}
                      {contextDetails.audit.projectSummary ? (
                        <div>
                          <span className="font-medium text-foreground">{gt("Project")}: </span>
                          {contextDetails.audit.projectSummary}
                        </div>
                      ) : null}
                    </div>
                  ) : contextDetails.audit.status === "running" ? (
                    <span className="text-2xs text-muted-foreground">
                      {gt("Files changed; generating summary and suggestions...")}
                    </span>
                  ) : (
                    <span className="text-2xs text-muted-foreground">
                      {gt("No rule or memory files to analyze.")}
                    </span>
                  )}

                  {contextDetails.audit.suggestions.length > 0 ? (
                    <div className="flex flex-col gap-1">
                      {contextDetails.audit.suggestions.map((item) => (
                        <div
                          key={`${item.scope}:${item.file}:${item.action}:${item.reason}`}
                          className="flex flex-col gap-0.5 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-2xs"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1">
                              <Badge
                                variant={
                                  item.severity === "high"
                                    ? "warning"
                                    : item.severity === "warn"
                                      ? "secondary"
                                      : "outline"
                                }
                                size="sm"
                              >
                                {item.scope === "global" ? gt("Global") : gt("Project")}
                              </Badge>
                              <span className="truncate font-mono font-medium text-foreground">
                                {item.file}
                              </span>
                            </div>
                            {item.estimatedSavings ? (
                              <span className="shrink-0 font-mono text-2xs text-success-foreground">
                                {item.estimatedSavings}
                              </span>
                            ) : null}
                          </div>
                          <div className="text-muted-foreground">
                            <span className="font-medium text-foreground">{item.action}: </span>
                            {item.reason}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            </section>
          ) : null}

          {/* 3. Session Storage & Provider Cores */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
              <span>{gt("Session storage & cores")}</span>
              {metrics ? (
                <span className="font-mono tabular-nums">
                  {formatBytes(metrics.totals.totalBytes)}
                </span>
              ) : null}
            </div>

            {metricsQuery.error && !metrics ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-2xs text-destructive-foreground">
                {metricsQuery.error}
              </div>
            ) : !metrics && metricsQuery.isPending ? (
              <div className="rounded-lg border border-border bg-secondary/30 p-2.5 text-center text-2xs text-muted-foreground">
                {gt("Measuring session storage...")}
              </div>
            ) : metrics ? (
              <>
                {/* Compact 2x2 Summary KPIs */}
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2 py-1.5">
                    <span className="text-2xs text-muted-foreground">{gt("Current storage")}</span>
                    <span className="text-xs font-semibold tabular-nums text-foreground">
                      {formatBytes(metrics.totals.totalBytes)}
                    </span>
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {gt("Native {native} · DB {db}", {
                        native: formatBytes(metrics.totals.nativeBytes),
                        db: formatBytes(metrics.totals.sqliteBytes),
                      })}
                    </span>
                  </div>

                  <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2 py-1.5">
                    <span className="text-2xs text-muted-foreground">{gt("Session cores")}</span>
                    <span className="text-xs font-semibold tabular-nums text-foreground">
                      {gt("{count} total", { count: metrics.cores.length })}
                    </span>
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {gt("{active} active · {retained} hot · {pruned} pruned", {
                        active: metrics.totals.activeCoreCount,
                        retained: metrics.totals.retainedCoreCount,
                        pruned: metrics.totals.prunedCoreCount,
                      })}
                    </span>
                  </div>

                  <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2 py-1.5">
                    <span className="text-2xs text-muted-foreground">
                      {metrics.activeProviderSupportsRollback
                        ? gt("Hot rollback zone")
                        : gt("Retention policy")}
                    </span>
                    <span className="text-xs font-semibold tabular-nums text-foreground">
                      {metrics.activeProviderSupportsRollback
                        ? gt("Last {count} turns", { count: metrics.hotZoneTurns.length })
                        : gt("Active core only")}
                    </span>
                    <span className="truncate text-2xs tabular-nums text-muted-foreground">
                      {metrics.activeProviderSupportsRollback
                        ? gt("Policy window: {max} formal turns", {
                            max: metrics.hotRollbackFormalTurns,
                          })
                        : gt("Retired cores are pruned automatically")}
                    </span>
                  </div>

                  <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2 py-1.5">
                    <span className="text-2xs text-muted-foreground">
                      {gt("Freed native space")}
                    </span>
                    <span className="text-xs font-semibold tabular-nums text-success-foreground">
                      {formatBytes(metrics.totals.freedNativeBytes)}
                    </span>
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {gt("{count} pruned history runs", { count: metrics.sqlite.prunedRunCount })}
                    </span>
                  </div>
                </div>

                {/* Provider Cores (live cores + single aggregated summary card for pruned cores) */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                    <span>{gt("Provider cores")}</span>
                    <span>{gt("Newest first")}</span>
                  </div>

                  {liveCores.length === 0 && prunedSummary === null ? (
                    <div className="rounded-lg border border-border bg-secondary/30 p-2.5 text-2xs text-muted-foreground">
                      {gt("No provider core created yet.")}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {liveCores.map((core) => {
                        const runRange = formatRunRange(core.firstRunOrdinal, core.lastRunOrdinal);
                        const createdIso = DateTime.formatIso(core.createdAt);
                        return (
                          <div
                            key={core.providerThreadId}
                            className={cn(
                              "flex flex-col gap-1 rounded-lg border border-border bg-secondary/30 p-2",
                              core.status === "active" && "border-success/40 bg-success/5",
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  aria-hidden
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    core.status === "active"
                                      ? "bg-success"
                                      : core.status === "hot_retained"
                                        ? "bg-info"
                                        : "bg-muted-foreground",
                                  )}
                                />
                                <span className="shrink-0 font-semibold text-foreground">
                                  {gt("Core #{index}", { index: core.coreIndex })}
                                </span>
                                {renderCoreStatusBadge(core)}
                              </div>
                              <span className="shrink-0 font-mono text-2xs font-semibold tabular-nums text-foreground">
                                {formatBytes(core.nativeStorageBytes)}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
                              <span>
                                {core.model
                                  ? `${driverLabel(core.driver)} · ${core.model}`
                                  : driverLabel(core.driver)}
                              </span>
                              {runRange !== null ? (
                                <span>{gt("Turns {range}", { range: runRange })}</span>
                              ) : null}
                              <span>
                                {gt("{count} compactions", { count: core.compactionCount })}
                              </span>
                              <span>{formatFullTimestamp(createdIso, timestampFormat)}</span>
                            </div>

                            {core.nativeSessionId !== null ? (
                              <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-1 text-2xs text-muted-foreground">
                                <span className="min-w-0 truncate font-mono">
                                  {core.nativeSessionId}
                                </span>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  onClick={() =>
                                    handleCopy(core.nativeSessionId!, core.nativeSessionId!)
                                  }
                                >
                                  {copiedKey === core.nativeSessionId ? (
                                    <>
                                      <CheckIcon className="size-3" aria-hidden />
                                      {gt("Copied")}
                                    </>
                                  ) : (
                                    <>
                                      <CopyIcon className="size-3" aria-hidden />
                                      {gt("Copy")}
                                    </>
                                  )}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}

                      {prunedSummary !== null ? (
                        <div className="flex flex-col gap-1 rounded-lg border border-border bg-secondary/20 p-2 opacity-80">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                aria-hidden
                                className="size-1.5 shrink-0 rounded-full bg-muted-foreground"
                              />
                              <span className="truncate font-semibold text-foreground">
                                {gt("Pruned cores ({count})", { count: prunedSummary.count })}
                              </span>
                              <Badge variant="outline" size="sm">
                                {gt("Native pruned")}
                              </Badge>
                            </div>
                            <span className="shrink-0 font-mono text-2xs font-semibold tabular-nums text-foreground">
                              {prunedSummary.freedNativeBytes > 0
                                ? gt("Freed {size}", {
                                    size: formatBytes(prunedSummary.freedNativeBytes),
                                  })
                                : "0 B"}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
                            {formatRunRange(
                              prunedSummary.firstRunOrdinal,
                              prunedSummary.lastRunOrdinal,
                            ) !== null ? (
                              <span>
                                {gt("Turns {range}", {
                                  range: formatRunRange(
                                    prunedSummary.firstRunOrdinal,
                                    prunedSummary.lastRunOrdinal,
                                  )!,
                                })}
                              </span>
                            ) : null}
                            <span>
                              {gt("{count} compactions", { count: prunedSummary.compactionCount })}
                            </span>
                            {prunedSummary.latestPrunedAtIso !== null ? (
                              <span>
                                {gt("Last pruned {time}", {
                                  time: formatFullTimestamp(
                                    prunedSummary.latestPrunedAtIso,
                                    timestampFormat,
                                  ),
                                })}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>

                {/* Hot Rollback Zone Anchors */}
                {metrics.activeProviderSupportsRollback ? (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                      <span>{gt("Hot rollback anchors")}</span>
                      <span>{gt("Formal user turns only")}</span>
                    </div>
                    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-secondary/30 p-2">
                      {metrics.hotZoneTurns.length === 0 ? (
                        <span className="text-2xs text-muted-foreground">
                          {gt("No formal rollbackable turns recorded yet.")}
                        </span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {metrics.hotZoneTurns.map((turn) => (
                            <SharedTooltipTrigger
                              key={turn.runId}
                              label={
                                turn.userMessagePreview ||
                                gt("Turn #{ordinal}", { ordinal: turn.ordinal })
                              }
                              render={
                                <span className="inline-flex cursor-default items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-2xs tabular-nums text-foreground" />
                              }
                            >
                              <span>#{turn.ordinal}</span>
                              {turn.coreIndex !== null ? (
                                <span className="text-muted-foreground">
                                  · {gt("Core #{index}", { index: turn.coreIndex })}
                                </span>
                              ) : null}
                            </SharedTooltipTrigger>
                          ))}
                        </div>
                      )}

                      {metrics.turnsUntilNextCoreRetire !== null &&
                      metrics.nextRetireCoreIndex !== null ? (
                        <p className="text-2xs text-muted-foreground">
                          {metrics.nextRetireCoreBytes !== null && metrics.nextRetireCoreBytes > 0
                            ? gt(
                                "{turns} more formal turns until Core #{core} leaves the hot zone and frees {size}.",
                                {
                                  turns: metrics.turnsUntilNextCoreRetire,
                                  core: metrics.nextRetireCoreIndex,
                                  size: formatBytes(metrics.nextRetireCoreBytes),
                                },
                              )
                            : gt(
                                "{turns} more formal turns until Core #{core} leaves the hot zone.",
                                {
                                  turns: metrics.turnsUntilNextCoreRetire,
                                  core: metrics.nextRetireCoreIndex,
                                },
                              )}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {/* SQLite Breakdown */}
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                    <span>{gt("Local database (SQLite)")}</span>
                    <span className="font-mono tabular-nums">
                      {formatBytes(metrics.sqlite.totalBytes)}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-secondary/30 p-2">
                    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                      {metrics.sqlite.totalBytes > 0 ? (
                        <>
                          <div className="h-full bg-success" style={{ width: `${qaPct}%` }} />
                          <div className="h-full bg-info" style={{ width: `${100 - qaPct}%` }} />
                        </>
                      ) : null}
                    </div>
                    <div className="flex flex-col gap-0.5 text-2xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                          <span aria-hidden className="size-1.5 rounded-xs bg-success" />
                          {gt("Conversation Q&A (kept permanently)")}
                        </span>
                        <span className="font-mono tabular-nums text-foreground">
                          {gt("{runs} turns · {size}", {
                            runs: metrics.sqlite.qaRunCount,
                            size: formatBytes(metrics.sqlite.qaBytes),
                          })}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                          <span aria-hidden className="size-1.5 rounded-xs bg-info" />
                          {gt("Work items (tools, commands, reasoning)")}
                        </span>
                        <span className="font-mono tabular-nums text-foreground">
                          {gt("{items} items · {size}", {
                            items: metrics.sqlite.workItemCount,
                            size: formatBytes(metrics.sqlite.workItemBytes),
                          })}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                          <span aria-hidden className="size-1.5 rounded-xs bg-border" />
                          {gt("Pruned historical runs (Q&A only)")}
                        </span>
                        <span className="font-mono tabular-nums text-foreground">
                          {gt("{runs} turns", { runs: metrics.sqlite.prunedRunCount })}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </>
            ) : null}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}
