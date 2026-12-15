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
import { useEffect, useState, type ReactNode } from "react";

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

const DRIVER_LABELS: Readonly<Record<string, string>> = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  opencode: "OpenCode",
  pi: "Pi",
  muse: "Muse Code",
  grok: "Grok",
  kiro: "Kiro",
  fx: "fx",
};

const formatDriverModel = (
  driver: string | null | undefined,
  model: string | null | undefined,
  fallback = "",
) => {
  if (!driver) return fallback;
  const label = DRIVER_LABELS[driver] ?? driver;
  return model ? `${label} · ${model}` : label;
};

const SEGMENT_BAR_CLASS: Readonly<Record<OrchestrationV2ContextSegmentKey, string>> = {
  base_overhead: "bg-muted-foreground/60",
  tool_outputs: "bg-warning",
  tool_calls: "bg-info",
  reasoning: "bg-primary",
  conversation: "bg-success",
  other: "bg-border",
};

const SUGGESTION_SEVERITY_VARIANT = {
  high: "warning",
  warn: "secondary",
} as const;

const CORE_STATUS_DOT_CLASS = {
  active: "bg-success",
  hot_retained: "bg-info",
  retired: "bg-muted-foreground",
  pruned: "bg-muted-foreground",
} as const;

function KpiCard(props: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly detail: ReactNode;
  readonly valueClassName?: string;
  readonly detailClassName?: string;
}) {
  return (
    <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2 py-1.5">
      <span className="text-2xs text-muted-foreground">{props.label}</span>
      <span
        className={cn("text-xs font-semibold tabular-nums text-foreground", props.valueClassName)}
      >
        {props.value}
      </span>
      <span className={cn("text-2xs tabular-nums text-muted-foreground", props.detailClassName)}>
        {props.detail}
      </span>
    </div>
  );
}

function CopyActionButton(props: {
  readonly copied: boolean;
  readonly onClick: () => void;
  readonly copiedLabel: string;
  readonly copyLabel: string;
}) {
  const Icon = props.copied ? CheckIcon : CopyIcon;
  return (
    <Button size="xs" variant="ghost" onClick={props.onClick}>
      <Icon className="size-3" aria-hidden />
      {props.copied ? props.copiedLabel : props.copyLabel}
    </Button>
  );
}

function QueryStateBanner(props: {
  readonly error: string | null | undefined;
  readonly isPending: boolean;
  readonly pendingLabel: string;
}) {
  if (props.error) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-2xs text-destructive-foreground">
        {props.error}
      </div>
    );
  }
  return props.isPending ? (
    <div className="rounded-lg border border-border bg-secondary/30 p-2.5 text-center text-2xs text-muted-foreground">
      {props.pendingLabel}
    </div>
  ) : null;
}

function FileGroupSection(props: {
  readonly title: string;
  readonly meta: ReactNode;
  readonly files: ReadonlyArray<OrchestrationV2ContextFileEntry>;
  readonly emptyLabel: string;
  readonly renderRow: (file: OrchestrationV2ContextFileEntry) => ReactNode;
  readonly divider?: boolean;
}) {
  return (
    <div className={cn("flex flex-col gap-1", props.divider && "border-t border-border/60 pt-1.5")}>
      <div className="flex items-center justify-between text-2xs text-muted-foreground">
        <span className="font-medium text-foreground">{props.title}</span>
        <span className="font-mono tabular-nums">{props.meta}</span>
      </div>
      {props.files.length === 0 ? (
        <span className="text-2xs text-muted-foreground">{props.emptyLabel}</span>
      ) : (
        <div className="flex flex-col gap-1">{props.files.map(props.renderRow)}</div>
      )}
    </div>
  );
}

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

  const queryArgs = props.visible
    ? { environmentId: props.environmentId, input: { threadId: props.threadId } }
    : null;
  const metricsQuery = useEnvironmentQuery(
    queryArgs ? orchestrationEnvironment.threadSessionMetrics(queryArgs) : null,
  );
  const contextQuery = useEnvironmentQuery(
    queryArgs ? orchestrationEnvironment.threadContextDetails(queryArgs) : null,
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
    const timer = window.setInterval(refreshContext, 2_000);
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

  const runPanelCommand = (
    setBusy: (busy: boolean) => void,
    promise: Promise<unknown>,
    refresh: () => void,
  ) => {
    setBusy(true);
    void promise
      .catch(() => undefined)
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const handleToggleRollover = () => {
    if (!metrics) return;
    runPanelCommand(
      setTogglingRollover,
      runSetPendingRollover({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, pendingRollover: !metrics.pendingRollover },
      }),
      metricsQuery.refresh,
    );
  };

  const handleReanalyze = () => {
    runPanelCommand(
      setReanalyzing,
      runReanalyze({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, forceAudit: true },
      }),
      contextQuery.refresh,
    );
  };

  const segmentLabels: Readonly<Record<OrchestrationV2ContextSegmentKey, string>> = {
    base_overhead: gt`Base & rules`,
    tool_outputs: gt`Tool outputs`,
    tool_calls: gt`Tool calls`,
    reasoning: gt`Reasoning`,
    conversation: gt`Conversation`,
    other: gt`Other`,
  };

  const renderCoreStatusBadge = (core: OrchestrationV2ThreadSessionCoreMetrics) => {
    if (core.status === "active") {
      return (
        <Badge variant="success" size="sm">
          {gt`Active`}
        </Badge>
      );
    }
    if (core.status === "hot_retained") {
      return (
        <Badge variant="info" size="sm">
          {core.rollbackable ? gt`Hot zone · Rollbackable` : gt`Hot zone`}
        </Badge>
      );
    }
    return (
      <Badge variant="secondary" size="sm">
        {gt`Retired`}
      </Badge>
    );
  };

  const renderFileHealthBadge = (file: OrchestrationV2ContextFileEntry) =>
    file.health === "bloat" ? (
      <Badge variant="warning" size="sm">
        {gt`Bloated`}
      </Badge>
    ) : file.health === "warn" ? (
      <Badge variant="secondary" size="sm">
        {gt`Large`}
      </Badge>
    ) : null;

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
            {gt`Upstream`}
          </Badge>
        ) : null}
        {renderFileHealthBadge(file)}
      </div>
      <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
        {formatBytes(file.bytes)} · {gt`${{ lines: file.lines }}L`} · ~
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
  const prunedRunRange = prunedSummary
    ? formatRunRange(prunedSummary.firstRunOrdinal, prunedSummary.lastRunOrdinal)
    : null;

  const isRefreshing = metricsQuery.isPending || contextQuery.isPending;

  const ctx = contextDetails?.context ?? null;
  const ctxPct =
    ctx && ctx.maxTokens && ctx.maxTokens > 0
      ? Math.min(100, Math.round((ctx.usedTokens / ctx.maxTokens) * 1000) / 10)
      : null;

  const copiedLabel = gt`Copied`;
  const copyLabel = gt`Copy`;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <h3 className="truncate text-xs font-semibold text-foreground">{gt`Session details`}</h3>
          {metrics?.pendingRollover ? (
            <Badge variant="warning" size="sm">
              {gt`Rollover on next turn`}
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
              {metrics.pendingRollover ? gt`Cancel rollover` : gt`Rollover next turn`}
            </Button>
          ) : null}
          <Button size="xs" variant="outline" disabled={isRefreshing} onClick={handleRefreshAll}>
            <RefreshCwIcon className={cn("size-3", isRefreshing && "animate-spin")} aria-hidden />
            {gt`Refresh`}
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
                {gt`Current context`}
              </span>
              {ctx ? (
                <span className="font-mono tabular-nums text-foreground">
                  {ctx.maxTokens
                    ? `${formatCompactTokens(ctx.usedTokens)} / ${formatCompactTokens(ctx.maxTokens)}${ctxPct !== null ? ` (${ctxPct}%)` : ""}`
                    : `${formatCompactTokens(ctx.usedTokens)} tok`}
                </span>
              ) : null}
            </div>

            {!ctx ? (
              <QueryStateBanner
                error={contextDetails ? null : contextQuery.error}
                isPending={contextQuery.isPending}
                pendingLabel={gt`Inspecting context composition...`}
              />
            ) : (
              <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/30 p-2">
                {/* Summary line */}
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
                  <span>{formatDriverModel(ctx.driver, ctx.model, gt`Active core`)}</span>
                  <div className="flex items-center gap-2 font-mono">
                    {ctx.cacheHitPct !== null ? (
                      <span>{gt`Cache ${{ pct: ctx.cacheHitPct }}%`}</span>
                    ) : null}
                    {ctx.avgDeltaPerStep !== null ? (
                      <span>
                        {gt`Avg ${{ delta: formatSignedTokens(ctx.avgDeltaPerStep) }}/step`}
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
                            <span className="truncate">{segmentLabels[seg.key]}</span>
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
                    {gt`No active context tokens recorded yet.`}
                  </span>
                )}

                {/* Top consuming tools */}
                {ctx.topTools.length > 0 ? (
                  <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
                    <span className="text-2xs text-muted-foreground">{gt`Top tools`}</span>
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
                      <span>{gt`Recent step growth`}</span>
                      <span className="font-mono tabular-nums">
                        {gt`${{ count: ctx.stepCount }} steps`}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {ctx.recentGrowth.map((step) => (
                        <SharedTooltipTrigger
                          key={step.stepIndex}
                          label={gt`Step #${{ step: step.stepIndex }}: ${{ total: formatCompactTokens(step.inputTokens) }} tok`}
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
            )}
          </section>

          {/* 2. Global & Project Rules / Memory Files + 58597 Advice */}
          {contextDetails ? (
            <section className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <FileTextIcon className="size-3" aria-hidden />
                  {gt`Rules & memory files`}
                </span>
                <span className="font-mono tabular-nums">
                  {gt`Injected ~${{
                    tokens: formatCompactTokens(
                      contextDetails.files.globalInjectedTokens +
                        contextDetails.files.projectInjectedTokens,
                    ),
                  }}`}
                </span>
              </div>

              <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/30 p-2">
                <FileGroupSection
                  title={gt`Global`}
                  meta={`${formatBytes(contextDetails.files.globalTotalBytes)} · ~${formatCompactTokens(contextDetails.files.globalInjectedTokens)} tok`}
                  files={contextDetails.files.globalFiles}
                  emptyLabel={gt`No global CLAUDE.md / AGENTS.md / GEMINI.md found.`}
                  renderRow={renderFileRow}
                />
                <FileGroupSection
                  divider
                  title={gt`Project`}
                  meta={
                    <>
                      {formatBytes(contextDetails.files.projectTotalBytes)}
                      {contextDetails.files.memoryTopicCount > 0
                        ? ` · ${gt`${{ count: contextDetails.files.memoryTopicCount }} memory docs`}`
                        : ""}
                    </>
                  }
                  files={contextDetails.files.projectFiles}
                  emptyLabel={gt`No project AGENTS.md / CLAUDE.md / MEMORY.md found.`}
                  renderRow={renderFileRow}
                />

                {/* 58597 Summary & Suggestions */}
                <div className="flex flex-col gap-1.5 border-t border-border/60 pt-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <BotIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="text-2xs font-medium text-foreground">
                        {gt`Aux model advice`}
                      </span>
                      {auditRunning ? (
                        <Badge variant="info" size="sm">
                          {gt`Analyzing...`}
                        </Badge>
                      ) : contextDetails.audit.status === "error" ? (
                        <Badge variant="warning" size="sm">
                          {gt`Failed`}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {contextDetails.audit.suggestions.length > 0 ? (
                        <CopyActionButton
                          copied={copiedKey === "audit-advice"}
                          onClick={() => handleCopy("audit-advice", buildCopyableAdvice())}
                          copiedLabel={copiedLabel}
                          copyLabel={copyLabel}
                        />
                      ) : null}
                      {contextDetails.audit.status !== "idle" ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={reanalyzing || auditRunning}
                          onClick={handleReanalyze}
                        >
                          <RefreshCwIcon
                            className={cn(
                              "size-3",
                              (reanalyzing || auditRunning) && "animate-spin",
                            )}
                            aria-hidden
                          />
                          {gt`Re-analyze`}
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
                          <span className="font-medium text-foreground">{gt`Global`}: </span>
                          {contextDetails.audit.globalSummary}
                        </div>
                      ) : null}
                      {contextDetails.audit.projectSummary ? (
                        <div>
                          <span className="font-medium text-foreground">{gt`Project`}: </span>
                          {contextDetails.audit.projectSummary}
                        </div>
                      ) : null}
                    </div>
                  ) : auditRunning ? (
                    <span className="text-2xs text-muted-foreground">
                      {gt`Files changed; generating summary and suggestions...`}
                    </span>
                  ) : (
                    <span className="text-2xs text-muted-foreground">
                      {gt`No rule or memory files to analyze.`}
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
                                  SUGGESTION_SEVERITY_VARIANT[
                                    item.severity as keyof typeof SUGGESTION_SEVERITY_VARIANT
                                  ] ?? "outline"
                                }
                                size="sm"
                              >
                                {item.scope === "global" ? gt`Global` : gt`Project`}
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
              <span>{gt`Session storage & cores`}</span>
              {metrics ? (
                <span className="font-mono tabular-nums">
                  {formatBytes(metrics.totals.totalBytes)}
                </span>
              ) : null}
            </div>

            {!metrics ? (
              <QueryStateBanner
                error={metricsQuery.error}
                isPending={metricsQuery.isPending}
                pendingLabel={gt`Measuring session storage...`}
              />
            ) : (
              <>
                {/* Compact 2x2 Summary KPIs */}
                <div className="grid grid-cols-2 gap-1.5">
                  <KpiCard
                    label={gt`Current storage`}
                    value={formatBytes(metrics.totals.totalBytes)}
                    detail={gt`Native ${{ native: formatBytes(metrics.totals.nativeBytes) }} · DB ${{ db: formatBytes(metrics.totals.sqliteBytes) }}`}
                  />
                  <KpiCard
                    label={gt`Session cores`}
                    value={gt`${{ count: metrics.cores.length }} total`}
                    detail={gt`${{ active: metrics.totals.activeCoreCount }} active · ${{ retained: metrics.totals.retainedCoreCount }} hot · ${{ pruned: metrics.totals.prunedCoreCount }} pruned`}
                  />
                  <KpiCard
                    label={
                      metrics.activeProviderSupportsRollback
                        ? gt`Hot rollback zone`
                        : gt`Retention policy`
                    }
                    value={
                      metrics.activeProviderSupportsRollback
                        ? gt`Last ${{ count: metrics.hotZoneTurns.length }} turns`
                        : gt`Active core only`
                    }
                    detail={
                      metrics.activeProviderSupportsRollback
                        ? gt`Policy window: ${{ max: metrics.hotRollbackFormalTurns }} formal turns`
                        : gt`Retired cores are pruned automatically`
                    }
                    detailClassName="truncate"
                  />
                  <KpiCard
                    label={gt`Freed native space`}
                    value={formatBytes(metrics.totals.freedNativeBytes)}
                    valueClassName="text-success-foreground"
                    detail={gt`${{ count: metrics.sqlite.prunedRunCount }} pruned history runs`}
                  />
                </div>

                {/* Provider Cores (live cores + single aggregated summary card for pruned cores) */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                    <span>{gt`Provider cores`}</span>
                    <span>{gt`Newest first`}</span>
                  </div>

                  {liveCores.length === 0 && prunedSummary === null ? (
                    <div className="rounded-lg border border-border bg-secondary/30 p-2.5 text-2xs text-muted-foreground">
                      {gt`No provider core created yet.`}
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
                                    CORE_STATUS_DOT_CLASS[core.status],
                                  )}
                                />
                                <span className="shrink-0 font-semibold text-foreground">
                                  {gt`Core #${{ index: core.coreIndex }}`}
                                </span>
                                {renderCoreStatusBadge(core)}
                              </div>
                              <span className="shrink-0 font-mono text-2xs font-semibold tabular-nums text-foreground">
                                {formatBytes(core.nativeStorageBytes)}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
                              <span>{formatDriverModel(core.driver, core.model)}</span>
                              {runRange !== null ? (
                                <span>{gt`Turns ${{ range: runRange }}`}</span>
                              ) : null}
                              <span>{gt`${{ count: core.compactionCount }} compactions`}</span>
                              <span>{formatFullTimestamp(createdIso, timestampFormat)}</span>
                            </div>

                            {core.nativeSessionId !== null ? (
                              <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-1 text-2xs text-muted-foreground">
                                <span className="min-w-0 truncate font-mono">
                                  {core.nativeSessionId}
                                </span>
                                <CopyActionButton
                                  copied={copiedKey === core.nativeSessionId}
                                  onClick={() =>
                                    handleCopy(core.nativeSessionId!, core.nativeSessionId!)
                                  }
                                  copiedLabel={copiedLabel}
                                  copyLabel={copyLabel}
                                />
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
                                {gt`Pruned cores (${{ count: prunedSummary.count }})`}
                              </span>
                              <Badge variant="outline" size="sm">
                                {gt`Native pruned`}
                              </Badge>
                            </div>
                            <span className="shrink-0 font-mono text-2xs font-semibold tabular-nums text-foreground">
                              {prunedSummary.freedNativeBytes > 0
                                ? gt`Freed ${{ size: formatBytes(prunedSummary.freedNativeBytes) }}`
                                : "0 B"}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
                            {prunedRunRange !== null ? (
                              <span>{gt`Turns ${{ range: prunedRunRange }}`}</span>
                            ) : null}
                            <span>
                              {gt`${{ count: prunedSummary.compactionCount }} compactions`}
                            </span>
                            {prunedSummary.latestPrunedAtIso !== null ? (
                              <span>
                                {gt`Last pruned ${{
                                  time: formatFullTimestamp(
                                    prunedSummary.latestPrunedAtIso,
                                    timestampFormat,
                                  ),
                                }}`}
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
                      <span>{gt`Hot rollback anchors`}</span>
                      <span>{gt`Formal user turns only`}</span>
                    </div>
                    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-secondary/30 p-2">
                      {metrics.hotZoneTurns.length === 0 ? (
                        <span className="text-2xs text-muted-foreground">
                          {gt`No formal rollbackable turns recorded yet.`}
                        </span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {metrics.hotZoneTurns.map((turn) => (
                            <SharedTooltipTrigger
                              key={turn.runId}
                              label={
                                turn.userMessagePreview || gt`Turn #${{ ordinal: turn.ordinal }}`
                              }
                              render={
                                <span className="inline-flex cursor-default items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-2xs tabular-nums text-foreground" />
                              }
                            >
                              <span>#{turn.ordinal}</span>
                              {turn.coreIndex !== null ? (
                                <span className="text-muted-foreground">
                                  · {gt`Core #${{ index: turn.coreIndex }}`}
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
                            ? gt`${{ turns: metrics.turnsUntilNextCoreRetire }} more formal turns until Core #${{ core: metrics.nextRetireCoreIndex }} leaves the hot zone and frees ${{ size: formatBytes(metrics.nextRetireCoreBytes) }}.`
                            : gt`${{ turns: metrics.turnsUntilNextCoreRetire }} more formal turns until Core #${{ core: metrics.nextRetireCoreIndex }} leaves the hot zone.`}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {/* SQLite Breakdown */}
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                    <span>{gt`Local database (SQLite)`}</span>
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
                      {[
                        {
                          key: "qa",
                          dotClass: "bg-success",
                          label: gt`Conversation Q&A (kept permanently)`,
                          value: gt`${{ runs: metrics.sqlite.qaRunCount }} turns · ${{ size: formatBytes(metrics.sqlite.qaBytes) }}`,
                        },
                        {
                          key: "work",
                          dotClass: "bg-info",
                          label: gt`Work items (tools, commands, reasoning)`,
                          value: gt`${{ items: metrics.sqlite.workItemCount }} items · ${{ size: formatBytes(metrics.sqlite.workItemBytes) }}`,
                        },
                        {
                          key: "pruned",
                          dotClass: "bg-border",
                          label: gt`Pruned historical runs (Q&A only)`,
                          value: gt`${{ runs: metrics.sqlite.prunedRunCount }} turns`,
                        },
                      ].map((row) => (
                        <div key={row.key} className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                            <span aria-hidden className={cn("size-1.5 rounded-xs", row.dotClass)} />
                            {row.label}
                          </span>
                          <span className="font-mono tabular-nums text-foreground">
                            {row.value}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}
