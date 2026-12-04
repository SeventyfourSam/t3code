import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import { DatabaseIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

interface ThreadDetailsSessionSummary {
  readonly totalCores: number;
  readonly activeCoreIndex: number | null;
  readonly retainedCores: number;
  readonly prunedCores: number;
  readonly activeCompactionCount: number;
  readonly pendingRollover: boolean;
}

function deriveThreadDetailsSessionSummary(
  projection: ThreadStructure | null | undefined,
): ThreadDetailsSessionSummary | null {
  if (!projection) return null;
  const rootCores = projection.providerThreads
    .filter((pt) => pt.ownerNodeId === null)
    .toSorted((a, b) => {
      const aOrd = a.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER;
      const bOrd = b.firstRunOrdinal ?? Number.MAX_SAFE_INTEGER;
      if (aOrd !== bOrd) return aOrd - bOrd;
      return DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt);
    });
  if (rootCores.length === 0) return null;

  const activeId = projection.thread.activeProviderThreadId;
  const activeIdx = rootCores.findIndex((core) => core.id === activeId);
  const activeCore = activeIdx >= 0 ? rootCores[activeIdx] : undefined;
  let retainedCores = 0;
  let prunedCores = 0;
  for (const core of rootCores) {
    if (core.id === activeId) continue;
    if (core.nativeHistoryPrunedAt != null) prunedCores += 1;
    else retainedCores += 1;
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
    activeCoreIndex: activeIdx >= 0 ? activeIdx + 1 : null,
    retainedCores,
    prunedCores,
    activeCompactionCount,
    pendingRollover: activeCore?.pendingRollover === true,
  };
}

export function ThreadDetailsSession(props: {
  readonly projection: ThreadStructure | null | undefined;
  readonly onOpenSession?: (() => void) | undefined;
}) {
  const gt = useGT();
  const summary = deriveThreadDetailsSessionSummary(props.projection);
  if (!summary) return null;

  const coreLabel =
    summary.activeCoreIndex !== null
      ? gt("Core #{index}", { index: summary.activeCoreIndex })
      : gt("{count} cores", { count: summary.totalCores });
  const tooltipLines = [
    gt("Cores: {total} total ({pruned} pruned)", {
      total: summary.totalCores,
      pruned: summary.prunedCores,
    }),
    gt("Active core compactions: {count}", { count: summary.activeCompactionCount }),
    summary.pendingRollover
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
            {summary.pendingRollover ? (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
            ) : null}
            <span className={cn(summary.pendingRollover && "text-warning-foreground")}>
              {summary.pendingRollover ? gt("Rollover queued") : coreLabel}
            </span>
          </span>
        </SharedTooltipTrigger>
      </div>
    </ThreadDetailsSection>
  );
}
