import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { isCanonicalRootProviderCore, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import { DatabaseIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { formatSessionBytes } from "./sessionStorageFormat";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

interface ThreadDetailsSessionSummary {
  readonly totalCores: number;
  readonly prunedCores: number;
  readonly activeCompactionCount: number;
  readonly pendingRollover: boolean;
}

function deriveThreadDetailsSessionSummary(
  projection: ThreadStructure | null | undefined,
): ThreadDetailsSessionSummary | null {
  if (!projection) return null;
  const activeId = projection.thread.activeProviderThreadId;
  const rootCores = projection.providerThreads
    .filter((pt) => isCanonicalRootProviderCore(pt, activeId))
    .toSorted((a, b) => {
      const aOrd = a.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER;
      const bOrd = b.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER;
      if (aOrd !== bOrd) return aOrd - bOrd;
      return DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt);
    });
  if (rootCores.length === 0) return null;

  const activeCore = rootCores.find((core) => core.id === activeId);
  let prunedCores = 0;
  for (const core of rootCores) {
    if (core.id === activeId) continue;
    if (core.nativeHistoryPrunedAt != null) prunedCores += 1;
  }

  let activeCompactionCount = 0;
  if (activeCore) {
    const rolledBackRunIds = new Set(
      projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    for (const item of projection.turnItems) {
      if (
        item.type === "compaction" &&
        item.status === "completed" &&
        item.providerThreadId === activeCore.id &&
        (item.runId === null || !rolledBackRunIds.has(item.runId))
      ) {
        activeCompactionCount += 1;
      }
    }
  }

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
  const metricsQuery = useEnvironmentQuery(
    summary !== null
      ? orchestrationEnvironment.threadSessionMetrics({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );
  if (!summary) return null;

  const metrics = metricsQuery.data;
  const pendingRollover = metrics?.pendingRollover ?? summary.pendingRollover;
  const totalCores = metrics?.cores.length ?? summary.totalCores;
  const prunedCores = metrics?.totals.prunedCoreCount ?? summary.prunedCores;
  const storageLabel = metrics ? formatSessionBytes(metrics.totals.totalBytes) : "-";

  const tooltipLines = [
    ...(metrics
      ? [
          gt("Storage: {total} (Native {native} · DB {db})", {
            total: formatSessionBytes(metrics.totals.totalBytes),
            native: formatSessionBytes(metrics.totals.nativeBytes),
            db: formatSessionBytes(metrics.totals.sqliteBytes),
          }),
        ]
      : []),
    gt("Cores: {total} total ({pruned} pruned)", {
      total: totalCores,
      pruned: prunedCores,
    }),
    gt("Active core compactions: {count}", { count: summary.activeCompactionCount }),
    pendingRollover
      ? gt("Pending rollover: next formal turn starts a fresh core")
      : gt("Click to inspect session cores, hot rollback zone, and storage"),
  ];

  return (
    <ThreadDetailsSection
      headingId="thread-details-session-heading"
      title={gt("Session")}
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
            <span className="shrink-0">{gt("Session")}</span>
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
