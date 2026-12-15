/**
 * Compact Session summary row in `ThreadDetailsPanel.tsx`, right-panel launcher/menu descriptors
 * for `RightPanelTabs.tsx`, and shared `formatSessionBytes` helper imported by
 * `SessionDetailsPanel.tsx`. React Compiler compatible.
 */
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

const BYTE_UNITS = ["KB", "MB", "GB", "TB"] as const;

export function formatSessionBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes / 1024,
    unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

// Derives instant core/compaction counts from local thread projection while excluding rolled-back
// runs, then overlays authoritative native/SQLite byte sizes once `threadSessionMetrics` resolves.
function summarizeSession(projection: ThreadStructure | null | undefined) {
  if (!projection) return null;
  const activeId = projection.thread.activeProviderThreadId;
  const cores = projection.providerThreads.filter((pt) =>
    isCanonicalRootProviderCore(pt, activeId),
  );
  if (!cores.length) return null;
  const active = cores.find((c) => c.id === activeId);
  const rolledBack = active
    ? new Set(projection.runs.filter((r) => r.status === "rolled_back").map((r) => r.id))
    : null;
  return {
    totalCores: cores.length,
    prunedCores: cores.filter((c) => c.id !== activeId && c.nativeHistoryPrunedAt != null).length,
    compactions: active
      ? projection.turnItems.filter(
          (i) =>
            i.type === "compaction" &&
            i.status === "completed" &&
            i.providerThreadId === active.id &&
            (i.runId === null || !rolledBack!.has(i.runId)),
        ).length
      : 0,
    pendingRollover: active?.pendingRollover === true,
  };
}

export function ThreadDetailsSession(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projection: ThreadStructure | null | undefined;
  readonly onOpenSession?: (() => void) | undefined;
}) {
  const gt = useGT();
  const summary = summarizeSession(props.projection);
  const metrics = useEnvironmentQuery(
    summary
      ? orchestrationEnvironment.threadSessionMetrics({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  ).data;
  if (!summary) return null;

  const pendingRollover = metrics?.pendingRollover ?? summary.pendingRollover;
  const lines = [
    ...(metrics
      ? [
          gt`Storage: ${{ total: formatSessionBytes(metrics.totals.totalBytes) }} (Native ${{ native: formatSessionBytes(metrics.totals.nativeBytes) }} · DB ${{ db: formatSessionBytes(metrics.totals.sqliteBytes) }})`,
        ]
      : []),
    gt`Cores: ${{ total: metrics?.cores.length ?? summary.totalCores }} total (${{ pruned: metrics?.totals.prunedCoreCount ?? summary.prunedCores }} pruned)`,
    gt`Active core compactions: ${{ count: summary.compactions }}`,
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
              {lines.map((line) => (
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
            {pendingRollover && (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
            )}
            <span className={cn(pendingRollover && "text-warning-foreground")}>
              {metrics ? formatSessionBytes(metrics.totals.totalBytes) : "-"}
            </span>
          </span>
        </SharedTooltipTrigger>
      </div>
    </ThreadDetailsSection>
  );
}

const SESSION_LABEL = msg("Session");
const SESSION_DESC = msg("Inspect session cores, hot rollback zone, and local storage.");
const SESSION_HINT = msg("Available for server threads.");
const SESSION_DISABLED = msg("Session details are only available for server threads.");

export const sessionEmptyStateItems = (
  onClick: (() => void) | undefined,
  available: boolean,
  resolve: M,
) =>
  onClick
    ? [
        {
          label: SESSION_LABEL,
          description: SESSION_DESC,
          icon: Database,
          shortcut: "I",
          available,
          disabledReason: resolve(SESSION_HINT),
          onClick,
        },
      ]
    : [];

export const sessionMenuItems = (
  onClick: (() => void) | undefined,
  available: boolean | undefined,
  resolve: M,
) =>
  onClick
    ? [
        {
          label: SESSION_LABEL,
          icon: Database,
          shortcut: "I",
          available: available === true,
          disabledReason: resolve(SESSION_DISABLED),
          onClick,
        },
      ]
    : [];
