import type {
  EnvironmentId,
  OrchestrationV2ThreadSessionCoreMetrics,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, DatabaseIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { formatFullTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { formatSessionBytes as formatBytes } from "./sessionStorageFormat";

function formatRunRange(first: number | null, last: number | null): string | null {
  if (first === null && last === null) return null;
  if (first !== null && last !== null && first !== last) return `${first}–${last}`;
  return String(first ?? last);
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

export function SessionDetailsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const query = useEnvironmentQuery(
    props.visible
      ? orchestrationEnvironment.threadSessionMetrics({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );

  const metrics = query.data;

  const handleCopy = (value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopiedId(value);
    window.setTimeout(() => {
      setCopiedId((current) => (current === value ? null : current));
    }, 1500);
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

  const qaPct =
    metrics && metrics.sqlite.totalBytes > 0
      ? Math.max(
          4,
          Math.min(96, Math.round((metrics.sqlite.qaBytes / metrics.sqlite.totalBytes) * 100)),
        )
      : 0;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5">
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
        <Button size="xs" variant="outline" disabled={query.isPending} onClick={query.refresh}>
          <RefreshCwIcon className={cn("size-3", query.isPending && "animate-spin")} aria-hidden />
          {gt("Refresh")}
        </Button>
      </div>

      <ScrollArea scrollFade className="min-h-0 flex-1">
        <div className="flex flex-col gap-3.5 p-3 text-xs">
          {query.error && !metrics ? (
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive-foreground">
              {query.error}
            </div>
          ) : null}

          {!metrics && query.isPending ? (
            <div className="py-8 text-center text-muted-foreground">
              {gt("Measuring session storage...")}
            </div>
          ) : null}

          {metrics ? (
            <>
              {/* 2x2 Summary KPIs */}
              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2.5 py-2">
                  <span className="text-2xs text-muted-foreground">{gt("Current storage")}</span>
                  <span className="text-sm font-semibold tabular-nums text-foreground">
                    {formatBytes(metrics.totals.totalBytes)}
                  </span>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {gt("Native {native} · DB {db}", {
                      native: formatBytes(metrics.totals.nativeBytes),
                      db: formatBytes(metrics.totals.sqliteBytes),
                    })}
                  </span>
                </div>

                <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2.5 py-2">
                  <span className="text-2xs text-muted-foreground">{gt("Session cores")}</span>
                  <span className="text-sm font-semibold tabular-nums text-foreground">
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

                <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2.5 py-2">
                  <span className="text-2xs text-muted-foreground">
                    {metrics.activeProviderSupportsRollback
                      ? gt("Hot rollback zone")
                      : gt("Retention policy")}
                  </span>
                  <span className="text-sm font-semibold tabular-nums text-foreground">
                    {metrics.activeProviderSupportsRollback
                      ? gt("Last {count} turns", { count: metrics.hotZoneTurns.length })
                      : gt("Active core only")}
                  </span>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {metrics.activeProviderSupportsRollback
                      ? gt("Policy window: {max} formal turns", {
                          max: metrics.hotRollbackFormalTurns,
                        })
                      : gt(
                          "Provider does not support rewind; retired cores are pruned automatically",
                        )}
                  </span>
                </div>

                <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary/40 px-2.5 py-2">
                  <span className="text-2xs text-muted-foreground">{gt("Freed native space")}</span>
                  <span className="text-sm font-semibold tabular-nums text-success-foreground">
                    {formatBytes(metrics.totals.freedNativeBytes)}
                  </span>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {gt("{count} pruned history runs", { count: metrics.sqlite.prunedRunCount })}
                  </span>
                </div>
              </div>

              {/* Provider Cores */}
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                  <span>{gt("Provider cores")}</span>
                  <span>{gt("Newest first")}</span>
                </div>

                {metrics.cores.length === 0 ? (
                  <div className="rounded-lg border border-border bg-secondary/30 p-3 text-muted-foreground">
                    {gt("No provider core created yet.")}
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {metrics.cores.map((core) => {
                      const runRange = formatRunRange(core.firstRunOrdinal, core.lastRunOrdinal);
                      const createdIso = DateTime.formatIso(core.createdAt);
                      const prunedIso =
                        core.nativeHistoryPrunedAt !== null
                          ? DateTime.formatIso(core.nativeHistoryPrunedAt)
                          : null;
                      return (
                        <div
                          key={core.providerThreadId}
                          className={cn(
                            "flex flex-col gap-1.5 rounded-lg border border-border bg-secondary/30 p-2.5",
                            core.status === "active" && "border-success/40 bg-success/5",
                            core.status === "pruned" && "opacity-70",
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
                              {core.status === "pruned"
                                ? core.freedNativeBytes !== null && core.freedNativeBytes > 0
                                  ? gt("Freed {size}", { size: formatBytes(core.freedNativeBytes) })
                                  : "0 B"
                                : formatBytes(core.nativeStorageBytes)}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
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
                            <span>
                              {prunedIso !== null
                                ? gt("Pruned {time}", {
                                    time: formatFullTimestamp(prunedIso, timestampFormat),
                                  })
                                : formatFullTimestamp(createdIso, timestampFormat)}
                            </span>
                          </div>

                          {core.nativeSessionId !== null ? (
                            <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-2xs text-muted-foreground">
                              <span className="min-w-0 truncate font-mono">
                                {core.nativeSessionId}
                              </span>
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() => handleCopy(core.nativeSessionId!)}
                              >
                                {copiedId === core.nativeSessionId ? (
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
                  </div>
                )}
              </div>

              {/* Hot Rollback Zone Anchors (rollback-capable providers only) */}
              {metrics.activeProviderSupportsRollback ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                    <span>{gt("Hot rollback anchors")}</span>
                    <span>{gt("Formal user turns only")}</span>
                  </div>
                  <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/30 p-2.5">
                    {metrics.hotZoneTurns.length === 0 ? (
                      <span className="text-2xs text-muted-foreground">
                        {gt("No formal rollbackable turns recorded yet.")}
                      </span>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {metrics.hotZoneTurns.map((turn) => (
                          <SharedTooltipTrigger
                            key={turn.runId}
                            label={
                              turn.userMessagePreview ||
                              gt("Turn #{ordinal}", { ordinal: turn.ordinal })
                            }
                            render={
                              <span className="inline-flex cursor-default items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-2xs tabular-nums text-foreground" />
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
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                  <span>{gt("Local database (SQLite)")}</span>
                  <span className="font-mono tabular-nums">
                    {formatBytes(metrics.sqlite.totalBytes)}
                  </span>
                </div>
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/30 p-2.5">
                  <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                    {metrics.sqlite.totalBytes > 0 ? (
                      <>
                        <div className="h-full bg-success" style={{ width: `${qaPct}%` }} />
                        <div className="h-full bg-info" style={{ width: `${100 - qaPct}%` }} />
                      </>
                    ) : null}
                  </div>
                  <div className="flex flex-col gap-1 text-2xs">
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
        </div>
      </ScrollArea>
    </div>
  );
}
