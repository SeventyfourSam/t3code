import {
  composerMetricLabels,
  composerMetricOrder,
  composerQuotaMetrics,
  composerTurnMetrics,
  formatComposerByteSize,
  formatComposerContextRange,
  formatComposerMetric,
  formatQuotaResetTime,
  resolveComposerMetricTone,
  type ComposerMetricTone,
} from "@t3tools/client-runtime/state/composer-metrics";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { CalendarDaysIcon, ChartPieIcon, Clock5Icon, DatabaseIcon, GaugeIcon } from "lucide-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const icons = {
  context: ChartPieIcon,
  cache: DatabaseIcon,
  speed: GaugeIcon,
  fiveHour: Clock5Icon,
  weekly: CalendarDaysIcon,
};

function toneClassName(tone: ComposerMetricTone, interactive = true): string | undefined {
  switch (tone) {
    case "warning":
      return "text-warning";
    case "danger":
      return "text-destructive font-medium";
    case "suggest":
      return cn(
        "rounded-full bg-destructive px-1.5 py-0.5 font-semibold text-destructive-foreground shadow-xs",
        interactive && "hover:bg-destructive/90",
      );
    default:
      return undefined;
  }
}

export function ComposerMetrics(props: {
  environmentId: EnvironmentId;
  projection: ThreadStructure | null | undefined;
  instanceId: ProviderInstanceId | null;
  model: string | null;
  providers: readonly ServerProvider[];
  sources: UsageLimitSourceSnapshots;
  canCompact?: boolean;
  isWorking?: boolean;
  onCompact?: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(props.environmentId),
  );
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const [pending, setPending] = useState(false);
  const [compactDialogOpen, setCompactDialogOpen] = useState(false);
  const onRefresh = async () => {
    if (!canRefresh || !props.instanceId || pending) return;
    setPending(true);
    try {
      await refresh({
        environmentId: props.environmentId,
        input: { instanceId: props.instanceId, usageOnly: true },
      });
    } finally {
      setPending(false);
    }
  };
  const minute = useNowMinute();
  const metrics = {
    ...composerTurnMetrics(props.projection, props.instanceId, props.model),
    ...composerQuotaMetrics(
      props.instanceId,
      props.model,
      props.providers,
      props.sources,
      Date.parse(minute + ":00Z"),
    ),
  };

  const contextRange = formatComposerContextRange(
    metrics.contextUsedTokens,
    metrics.contextLimitTokens,
  );
  const imageSizeLabel = formatComposerByteSize(metrics.activeImageBytes);
  const activeImagesSummary =
    metrics.activeImageCount != null && metrics.activeImageCount > 0
      ? imageSizeLabel !== null
        ? gt("Active images: {count} (~{size}/turn)", {
            count: metrics.activeImageCount,
            size: imageSizeLabel,
          })
        : gt("Active images: {count}", { count: metrics.activeImageCount })
      : null;

  const contextClickable =
    Boolean(props.onCompact) && Boolean(props.canCompact) && !props.isWorking;
  const contextDisabledWhileRunning = Boolean(props.onCompact) && Boolean(props.isWorking);

  const handleConfirmCompact = () => {
    setCompactDialogOpen(false);
    props.onCompact?.();
  };

  return (
    <>
      <div
        data-composer-metrics=""
        className="mx-auto flex w-max flex-nowrap items-center gap-x-3 px-1 text-2xs leading-4 tabular-nums text-muted-foreground sm:gap-x-4 sm:text-xs"
      >
        {composerMetricOrder.map((metric) => {
          const Icon = icons[metric];
          const tone = resolveComposerMetricTone(metric, metrics);
          const isQuotaRefresh =
            (metric === "fiveHour" || metric === "weekly") && canRefresh && !!props.instanceId;
          const isContextButton =
            metric === "context" && (contextClickable || contextDisabledWhileRunning);
          const actionable = isQuotaRefresh || isContextButton;
          const label = m(composerMetricLabels[metric]);

          let tooltipLabel: string;
          if (metric === "context") {
            const parts: string[] = [];
            if (contextRange !== null) {
              const pct = metrics.context !== null ? ` (${Math.round(metrics.context)}%)` : "";
              parts.push(`${label} · ${contextRange}${pct}`);
            } else {
              parts.push(label);
            }
            if (activeImagesSummary !== null) {
              parts.push(activeImagesSummary);
            }
            if (metrics.compactionAdvice !== null) {
              parts.push(
                metrics.compactionAdvice.decision === "suggest_new_thread"
                  ? gt("New thread suggested: {reason}", {
                      reason: metrics.compactionAdvice.reason,
                    })
                  : gt("Compact suggested: {reason}", {
                      reason: metrics.compactionAdvice.reason,
                    }),
              );
            }
            if (contextClickable) {
              parts.push(gt("Click to compact context"));
            } else if (contextDisabledWhileRunning) {
              parts.push(gt("Wait for the current turn to finish before compacting"));
            }
            tooltipLabel = parts.join(" · ");
          } else {
            const detail =
              metric === "fiveHour"
                ? formatQuotaResetTime(metrics.fiveHourResetsAt)
                : metric === "weekly"
                  ? formatQuotaResetTime(metrics.weeklyResetsAt)
                  : null;
            tooltipLabel =
              detail !== null
                ? `${label} · ${detail}`
                : isQuotaRefresh
                  ? `${label} · ${gt("Refresh")}`
                  : label;
          }

          const displayValue =
            metric === "context"
              ? formatComposerMetric("context", metrics.contextUsedTokens)
              : formatComposerMetric(metric, metrics[metric]);
          const suggestSuffix =
            metric === "context" && tone === "suggest"
              ? metrics.compactionAdvice?.decision === "suggest_new_thread"
                ? ` · ${gt("New thread")}`
                : ` · ${gt("Compact")}`
              : "";

          const isButtonDisabled = isContextButton ? !contextClickable : pending;
          const handleButtonClick = () => {
            if (isButtonDisabled) return;
            if (isContextButton) {
              setCompactDialogOpen(true);
            } else {
              void onRefresh();
            }
          };

          return (
            <SharedTooltipTrigger
              key={metric}
              label={tooltipLabel}
              render={
                actionable ? (
                  <button
                    type="button"
                    aria-disabled={isButtonDisabled || undefined}
                    aria-busy={isQuotaRefresh && pending ? true : undefined}
                    onClick={handleButtonClick}
                    className={cn(
                      "inline-flex items-center gap-1 whitespace-nowrap rounded-sm focus-visible:outline-ring",
                      isButtonDisabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                      !isButtonDisabled && tone !== "suggest" && "hover:text-foreground",
                      toneClassName(tone, !isButtonDisabled),
                    )}
                  />
                ) : (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 whitespace-nowrap",
                      toneClassName(tone, false),
                    )}
                  />
                )
              }
            >
              <Icon aria-hidden="true" className="size-3 shrink-0" />
              <span className="sr-only">{label} </span>
              {displayValue}
              {suggestSuffix}
            </SharedTooltipTrigger>
          );
        })}
      </div>

      <AlertDialog open={compactDialogOpen} onOpenChange={setCompactDialogOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt("Compact conversation context?")}</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block">
                {contextRange !== null
                  ? gt(
                      "Current context usage is {range}. Compaction summarizes earlier turns and clears old tool outputs and images from the active window.",
                      { range: contextRange },
                    )
                  : gt(
                      "Compaction summarizes earlier turns and clears old tool outputs and images from the active window.",
                    )}
              </span>
              {activeImagesSummary !== null ? (
                <span className="mt-2 block text-foreground">{activeImagesSummary}</span>
              ) : null}
              {metrics.compactionAdvice !== null ? (
                <span className="mt-2 block text-foreground">
                  {gt("Evaluation note: {reason}", { reason: metrics.compactionAdvice.reason })}
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button variant="destructive" onClick={handleConfirmCompact}>
              {gt("Compact")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
