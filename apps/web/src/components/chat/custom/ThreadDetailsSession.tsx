import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { isCanonicalRootProviderCore, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { type M, msg, useGT } from "gt-react";
import { Database, DatabaseIcon } from "lucide-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { ThreadDetailsControl } from "../ThreadDetailsControl";
import { ThreadDetailsSection } from "../ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "../threadDetailsPanelStyles";

export function formatSessionBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unitIndex]}`;
}

function deriveThreadDetailsSessionSummary(projection: ThreadStructure | null | undefined) {
  if (!projection) return null;
  const activeId = projection.thread.activeProviderThreadId;
  const rootCores = projection.providerThreads.filter((pt) =>
    isCanonicalRootProviderCore(pt, activeId),
  );
  if (rootCores.length === 0) return null;

  const activeCore = rootCores.find((core) => core.id === activeId);
  const prunedCores = rootCores.filter(
    (core) => core.id !== activeId && core.nativeHistoryPrunedAt != null,
  ).length;
  const rolledBackRunIds = activeCore
    ? new Set(projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id))
    : null;
  const activeCompactionCount = activeCore
    ? projection.turnItems.filter(
        (item) =>
          item.type === "compaction" &&
          item.status === "completed" &&
          item.providerThreadId === activeCore.id &&
          (item.runId === null || !rolledBackRunIds!.has(item.runId)),
      ).length
    : 0;

  return {
    totalCores: rootCores.length,
    prunedCores,
    activeCompactionCount,
    pendingRollover: activeCore?.pendingRollover === true,
  };
}

export function ThreadDetailsSession(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projection: ThreadStructure | null | undefined;
  readonly onOpenSession?: (() => void) | undefined;
}) {
  const gt = useGT();
  const summary = deriveThreadDetailsSessionSummary(props.projection);
  const metrics = useEnvironmentQuery(
    summary !== null
      ? orchestrationEnvironment.threadSessionMetrics({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  ).data;
  if (!summary) return null;

  const pendingRollover = metrics?.pendingRollover ?? summary.pendingRollover;
  const totalCores = metrics?.cores.length ?? summary.totalCores;
  const prunedCores = metrics?.totals.prunedCoreCount ?? summary.prunedCores;
  const storageLabel = metrics ? formatSessionBytes(metrics.totals.totalBytes) : "-";
  const tooltipLines = [
    ...(metrics
      ? [
          gt`Storage: ${{ total: formatSessionBytes(metrics.totals.totalBytes) }} (Native ${{ native: formatSessionBytes(metrics.totals.nativeBytes) }} · DB ${{ db: formatSessionBytes(metrics.totals.sqliteBytes) }})`,
        ]
      : []),
    gt`Cores: ${{ total: totalCores }} total (${{ pruned: prunedCores }} pruned)`,
    gt`Active core compactions: ${{ count: summary.activeCompactionCount }}`,
    pendingRollover
      ? gt`Pending rollover: next formal turn starts a fresh core`
      : gt`Click to inspect session cores, hot rollback zone, and storage`,
  ];

  return (
    <ThreadDetailsSection
      headingId="thread-details-session-heading"
      title={gt`Session`}
      showHeading={false}
    >
      <div className="flex flex-col">
        <SharedTooltipTrigger
          label={
            <div className="flex flex-col gap-0.5 text-left">
              {tooltipLines.map((line) => (
                <span key={line}>{line}</span>
              ))}
            </div>
          }
          render={
            <ThreadDetailsControl
              variant="ghost"
              size="sm"
              part="row"
              disabled={!props.onOpenSession}
              onClick={props.onOpenSession}
            />
          }
        >
          <DatabaseIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className="shrink-0">{gt`Session`}</span>
          </span>
          <span className="ms-auto inline-flex shrink-0 items-center gap-1.5 text-xs font-normal tabular-nums text-muted-foreground">
            {pendingRollover ? (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
            ) : null}
            <span className={cn(pendingRollover && "text-warning-foreground")}>{storageLabel}</span>
          </span>
        </SharedTooltipTrigger>
      </div>
    </ThreadDetailsSection>
  );
}

const SESSION_UNAVAILABLE_HINT = msg("Available for server threads.");
const SESSION_DISABLED_REASON = msg("Session details are only available for server threads.");

export function sessionEmptyStateItems(
  onAddSession: (() => void) | undefined,
  available: boolean,
  resolve: M,
) {
  return onAddSession
    ? [
        {
          label: msg("Session"),
          description: msg("Inspect session cores, hot rollback zone, and local storage."),
          icon: Database,
          shortcut: "I",
          available,
          disabledReason: resolve(SESSION_UNAVAILABLE_HINT),
          onClick: onAddSession,
        },
      ]
    : [];
}

export function sessionMenuItems(
  onAddSession: (() => void) | undefined,
  available: boolean | undefined,
  resolve: M,
) {
  return onAddSession
    ? [
        {
          label: msg("Session"),
          icon: Database,
          shortcut: "I",
          available: available === true,
          disabledReason: resolve(SESSION_DISABLED_REASON),
          onClick: onAddSession,
        },
      ]
    : [];
}
