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
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { CalendarDaysIcon, ChartPieIcon, Clock5Icon, DatabaseIcon, GaugeIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

const ICONS = {
  context: ChartPieIcon,
  cache: DatabaseIcon,
  speed: GaugeIcon,
  fiveHour: Clock5Icon,
  weekly: CalendarDaysIcon,
};

const toneClassName = (tone: ComposerMetricTone, interactive = true) =>
  tone === "warning"
    ? "text-warning-foreground"
    : tone === "danger"
      ? "text-destructive-foreground font-medium"
      : tone === "suggest"
        ? cn(
            "rounded-full bg-destructive px-2 py-0.5 font-medium text-white shadow-xs dark:bg-destructive/80",
            interactive && "hover:bg-destructive/90 dark:hover:bg-destructive/90",
          )
        : undefined;

const toneColors = (tone: ComposerMetricTone) =>
  tone === "danger" || tone === "suggest"
    ? { text: "text-destructive-foreground", bar: "bg-destructive" }
    : tone === "warning"
      ? { text: "text-warning-foreground", bar: "bg-warning" }
      : { text: "text-muted-foreground", bar: "bg-muted-foreground" };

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
    await refresh({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, usageOnly: true },
    });
    setPending(false);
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
        ? gt`Active images: ${{ count: metrics.activeImageCount }} (~${{ size: imageSizeLabel }}/turn)`
        : gt`Active images: ${{ count: metrics.activeImageCount }}`
      : null;
  const contextClickable =
    Boolean(props.onCompact) && Boolean(props.canCompact) && !props.isWorking;
  const contextDisabledWhileRunning = Boolean(props.onCompact) && Boolean(props.isWorking);

  return (
    <>
      <div
        data-composer-metrics=""
        className="mx-auto flex w-max flex-nowrap items-center gap-x-3 px-1 text-2xs leading-4 tabular-nums text-muted-foreground sm:gap-x-4 sm:text-xs"
      >
        {composerMetricOrder.map((metric) => {
          const Icon = ICONS[metric];
          const tone = resolveComposerMetricTone(metric, metrics);
          const isQuotaRefresh =
            (metric === "fiveHour" || metric === "weekly") && canRefresh && !!props.instanceId;
          const isContextButton =
            metric === "context" && (contextClickable || contextDisabledWhileRunning);
          const actionable = isQuotaRefresh || isContextButton;
          const label = m(composerMetricLabels[metric]);

          let tooltipLabel: ReactNode;
          let tooltipKey: string;
          if (metric === "context") {
            const pct = metrics.context !== null ? Math.round(metrics.context) : null;
            const imageCount = metrics.activeImageCount ?? 0;
            const imageBytes = metrics.activeImageBytes ?? 0;
            const imageDanger =
              imageCount >= metrics.thresholds.imageCountDanger ||
              imageBytes >= metrics.thresholds.imageBytesDanger;
            const imageWarn =
              imageCount >= metrics.thresholds.imageCountWarn ||
              imageBytes >= metrics.thresholds.imageBytesWarn;
            const colors = toneColors(tone);
            const hasRichDetails =
              contextRange !== null ||
              imageCount > 0 ||
              metrics.compactionAdvice !== null ||
              contextDisabledWhileRunning;
            tooltipKey = `${contextRange ?? ""}|${pct ?? ""}|${imageCount}|${imageSizeLabel ?? ""}|${metrics.compactionAdvice?.decision ?? ""}|${metrics.compactionAdvice?.reason ?? ""}|${contextDisabledWhileRunning ? "r" : "i"}|${tone}`;
            tooltipLabel = hasRichDetails ? (
              <div className="flex min-w-52 max-w-72 flex-col gap-1.5 py-0.5 text-left">
                {contextRange !== null ? (
                  <div>
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="text-2xs text-muted-foreground">{gt`Context usage`}</span>
                      <span className="inline-flex items-baseline gap-1.5 font-semibold tabular-nums text-popover-foreground">
                        <span>{contextRange}</span>
                        {pct !== null ? (
                          <span className={cn("text-2xs font-medium", colors.text)}>{pct}%</span>
                        ) : null}
                      </span>
                    </div>
                    {pct !== null ? (
                      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-foreground/10">
                        <div
                          className={cn("h-full rounded-full", colors.bar)}
                          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="text-popover-foreground">{label}</div>
                )}
                {imageCount > 0 ? (
                  <div className="flex items-center justify-between gap-3 text-2xs tabular-nums">
                    <span className="text-muted-foreground">{gt`Active images`}</span>
                    <span
                      className={
                        imageDanger
                          ? "font-medium text-destructive-foreground"
                          : imageWarn
                            ? "text-warning-foreground"
                            : "text-popover-foreground"
                      }
                    >
                      {imageSizeLabel !== null
                        ? gt`${{ count: imageCount }} · ~${{ size: imageSizeLabel }}/turn`
                        : String(imageCount)}
                    </span>
                  </div>
                ) : null}
                {metrics.compactionAdvice !== null ? (
                  <>
                    <div className="h-px bg-border" />
                    <div className="flex flex-col gap-0.5">
                      <div className="inline-flex items-center gap-1.5 text-2xs font-semibold text-destructive-foreground">
                        <span
                          aria-hidden
                          className="size-1.5 shrink-0 rounded-full bg-destructive"
                        />
                        {metrics.compactionAdvice.decision === "suggest_new_thread"
                          ? gt`New thread suggested`
                          : gt`Compact suggested`}
                      </div>
                      <div className="text-xs leading-relaxed text-popover-foreground/90">
                        {metrics.compactionAdvice.reason}
                      </div>
                    </div>
                  </>
                ) : null}
                {contextDisabledWhileRunning ? (
                  <>
                    <div className="h-px bg-border" />
                    <div className="text-2xs text-muted-foreground">
                      {gt`Wait for the current turn to finish before compacting`}
                    </div>
                  </>
                ) : null}
              </div>
            ) : (
              label
            );
          } else {
            const detail =
              metric === "fiveHour"
                ? formatQuotaResetTime(metrics.fiveHourResetsAt)
                : metric === "weekly"
                  ? formatQuotaResetTime(metrics.weeklyResetsAt)
                  : null;
            tooltipKey =
              detail !== null
                ? `${label} · ${detail}`
                : isQuotaRefresh
                  ? `${label} · ${gt`Refresh`}`
                  : label;
            tooltipLabel = tooltipKey;
          }

          const displayValue =
            metric === "context"
              ? formatComposerMetric("context", metrics.contextUsedTokens)
              : formatComposerMetric(metric, metrics[metric]);
          const isButtonDisabled = isContextButton ? !contextClickable : pending;

          return (
            <SharedTooltipTrigger
              key={metric}
              label={tooltipLabel}
              contentKey={tooltipKey}
              render={
                actionable ? (
                  <button
                    type="button"
                    aria-disabled={isButtonDisabled || undefined}
                    aria-busy={isQuotaRefresh && pending ? true : undefined}
                    onClick={() => {
                      if (isButtonDisabled) return;
                      if (isContextButton) setCompactDialogOpen(true);
                      else void onRefresh();
                    }}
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
            </SharedTooltipTrigger>
          );
        })}
      </div>

      <AlertDialog open={compactDialogOpen} onOpenChange={setCompactDialogOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Compact conversation context?`}</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block">
                {contextRange !== null
                  ? gt`Current context usage is ${{ range: contextRange }}. Compaction summarizes earlier turns and clears old tool outputs and images from the active window.`
                  : gt`Compaction summarizes earlier turns and clears old tool outputs and images from the active window.`}
              </span>
              {activeImagesSummary !== null ? (
                <span className="mt-2 block text-foreground">{activeImagesSummary}</span>
              ) : null}
              {metrics.compactionAdvice !== null ? (
                <span className="mt-2 block text-foreground">
                  {gt`Evaluation note: ${{ reason: metrics.compactionAdvice.reason }}`}
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setCompactDialogOpen(false);
                props.onCompact?.();
              }}
            >
              {gt`Compact`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
