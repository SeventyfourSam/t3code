/**
 * Compact web composer footer strip showing context usage, cache rate, output speed, and 5h/7d
 * quotas with manual quota refresh and compaction confirmation dialog. Mounted by `ChatView.tsx`;
 * consumes pure metrics from `@t3tools/client-runtime/state/composer-metrics` (React Compiler safe).
 */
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
const TONE_TEXT_BAR: Record<ComposerMetricTone, { text: string; bar: string }> = {
  normal: { text: "text-muted-foreground", bar: "bg-muted-foreground" },
  warning: { text: "text-warning-foreground", bar: "bg-warning" },
  danger: { text: "text-destructive-foreground", bar: "bg-destructive" },
  suggest: { text: "text-destructive-foreground", bar: "bg-destructive" },
};
const toneCls = (tone: ComposerMetricTone, interactive: boolean) =>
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

export function ComposerMetrics(props: {
  environmentId: EnvironmentId;
  projection: ThreadStructure | null | undefined;
  instanceId: ProviderInstanceId | null;
  model: string | null;
  providers: readonly ServerProvider[];
  sources?: UsageLimitSourceSnapshots | undefined;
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
  const [compactOpen, setCompactOpen] = useState(false);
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
      props.sources ?? [],
      Date.parse(minute + ":00Z"),
    ),
  };
  const ctxRange = formatComposerContextRange(
    metrics.contextUsedTokens,
    metrics.contextLimitTokens,
  );
  const imgSize = formatComposerByteSize(metrics.activeImageBytes);
  const imgCount = metrics.activeImageCount ?? 0;
  const imgBytes = metrics.activeImageBytes ?? 0;
  const ctxClickable = Boolean(props.onCompact && props.canCompact && !props.isWorking);
  const ctxDisabledWhileRunning = Boolean(props.onCompact && props.isWorking);

  const renderContextTooltip = (
    label: string,
    tone: ComposerMetricTone,
  ): { label: ReactNode; key: string } => {
    const pct = metrics.context !== null ? Math.round(metrics.context) : null;
    const advice = metrics.compactionAdvice;
    // Explicit `contentKey` lets `SharedTooltipTrigger` refresh rich JSX tooltip content when live
    // token/image counts or compaction advice change while the pointer stays hovered.
    const key = `${ctxRange ?? ""}|${pct ?? ""}|${imgCount}|${imgSize ?? ""}|${advice?.decision ?? ""}|${advice?.reason ?? ""}|${ctxDisabledWhileRunning ? "r" : "i"}|${tone}`;
    if (ctxRange === null && imgCount === 0 && !advice && !ctxDisabledWhileRunning)
      return { label, key };
    const colors = TONE_TEXT_BAR[tone];
    const imgDanger =
      imgCount >= metrics.thresholds.imageCountDanger ||
      imgBytes >= metrics.thresholds.imageBytesDanger;
    const imgWarn =
      imgCount >= metrics.thresholds.imageCountWarn ||
      imgBytes >= metrics.thresholds.imageBytesWarn;
    return {
      key,
      label: (
        <div className="flex min-w-52 max-w-72 flex-col gap-1.5 py-0.5 text-left">
          {ctxRange !== null ? (
            <div>
              <div className="flex items-baseline justify-between gap-4">
                <span className="text-2xs text-muted-foreground">{gt`Context usage`}</span>
                <span className="inline-flex items-baseline gap-1.5 font-semibold tabular-nums text-popover-foreground">
                  <span>{ctxRange}</span>
                  {pct !== null && (
                    <span className={cn("text-2xs font-medium", colors.text)}>{pct}%</span>
                  )}
                </span>
              </div>
              {pct !== null && (
                <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-foreground/10">
                  <div
                    className={cn("h-full rounded-full", colors.bar)}
                    style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="text-popover-foreground">{label}</div>
          )}
          {imgCount > 0 && (
            <div className="flex items-center justify-between gap-3 text-2xs tabular-nums">
              <span className="text-muted-foreground">{gt`Active images`}</span>
              <span
                className={
                  imgDanger
                    ? "font-medium text-destructive-foreground"
                    : imgWarn
                      ? "text-warning-foreground"
                      : "text-popover-foreground"
                }
              >
                {imgSize !== null
                  ? gt`${{ count: imgCount }} · ~${{ size: imgSize }}/turn`
                  : String(imgCount)}
              </span>
            </div>
          )}
          {advice && (
            <>
              <div className="h-px bg-border" />
              <div className="flex flex-col gap-0.5">
                <div className="inline-flex items-center gap-1.5 text-2xs font-semibold text-destructive-foreground">
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
                  {advice.decision === "suggest_new_thread"
                    ? gt`New thread suggested`
                    : gt`Compact suggested`}
                </div>
                <div className="text-xs leading-relaxed text-popover-foreground/90">
                  {advice.reason}
                </div>
              </div>
            </>
          )}
          {ctxDisabledWhileRunning && (
            <>
              <div className="h-px bg-border" />
              <div className="text-2xs text-muted-foreground">{gt`Wait for the current turn to finish before compacting`}</div>
            </>
          )}
        </div>
      ),
    };
  };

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
          const isCtxBtn = metric === "context" && (ctxClickable || ctxDisabledWhileRunning);
          const label = m(composerMetricLabels[metric]);
          const tooltip =
            metric === "context"
              ? renderContextTooltip(label, tone)
              : (() => {
                  const detail =
                    metric === "fiveHour"
                      ? formatQuotaResetTime(metrics.fiveHourResetsAt)
                      : metric === "weekly"
                        ? formatQuotaResetTime(metrics.weeklyResetsAt)
                        : null;
                  const text =
                    detail !== null
                      ? `${label} · ${detail}`
                      : isQuotaRefresh
                        ? `${label} · ${gt`Refresh`}`
                        : label;
                  return { label: text, key: text };
                })();
          const disabled = isCtxBtn ? !ctxClickable : pending;
          return (
            <SharedTooltipTrigger
              key={metric}
              label={tooltip.label}
              contentKey={tooltip.key}
              render={
                isQuotaRefresh || isCtxBtn ? (
                  <button
                    type="button"
                    aria-disabled={disabled || undefined}
                    aria-busy={isQuotaRefresh && pending ? true : undefined}
                    onClick={() => {
                      if (disabled) return;
                      if (isCtxBtn) setCompactOpen(true);
                      else void onRefresh();
                    }}
                    className={cn(
                      "inline-flex items-center gap-1 whitespace-nowrap rounded-sm focus-visible:outline-ring",
                      disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                      !disabled && tone !== "suggest" && "hover:text-foreground",
                      toneCls(tone, !disabled),
                    )}
                  />
                ) : (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 whitespace-nowrap",
                      toneCls(tone, false),
                    )}
                  />
                )
              }
            >
              <Icon aria-hidden="true" className="size-3 shrink-0" />
              <span className="sr-only">{label} </span>
              {formatComposerMetric(
                metric,
                metric === "context" ? metrics.contextUsedTokens : metrics[metric],
              )}
            </SharedTooltipTrigger>
          );
        })}
      </div>

      <AlertDialog open={compactOpen} onOpenChange={setCompactOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Compact conversation context?`}</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block">
                {ctxRange !== null
                  ? gt`Current context usage is ${{ range: ctxRange }}. Compaction summarizes earlier turns and clears old tool outputs and images from the active window.`
                  : gt`Compaction summarizes earlier turns and clears old tool outputs and images from the active window.`}
              </span>
              {imgCount > 0 && (
                <span className="mt-2 block text-foreground">
                  {imgSize !== null
                    ? gt`Active images: ${{ count: imgCount }} (~${{ size: imgSize }}/turn)`
                    : gt`Active images: ${{ count: imgCount }}`}
                </span>
              )}
              {metrics.compactionAdvice && (
                <span className="mt-2 block text-foreground">
                  {gt`Evaluation note: ${{ reason: metrics.compactionAdvice.reason }}`}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setCompactOpen(false);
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
