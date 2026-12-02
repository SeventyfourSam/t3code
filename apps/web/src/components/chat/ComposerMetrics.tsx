import {
  composerMetricLabels,
  composerMetricOrder,
  composerQuotaMetrics,
  composerTurnMetrics,
  formatComposerContextRange,
  formatComposerMetric,
  formatQuotaResetTime,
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const icons = {
  context: ChartPieIcon,
  cache: DatabaseIcon,
  speed: GaugeIcon,
  fiveHour: Clock5Icon,
  weekly: CalendarDaysIcon,
};

export function ComposerMetrics(props: {
  environmentId: EnvironmentId;
  projection: ThreadStructure | null | undefined;
  instanceId: ProviderInstanceId | null;
  model: string | null;
  providers: readonly ServerProvider[];
  sources: UsageLimitSourceSnapshots;
}) {
  const m = useMessages();
  const gt = useGT();
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(props.environmentId),
  );
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const [pending, setPending] = useState(false);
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
  return (
    <div
      data-composer-metrics=""
      className="mx-auto flex w-max flex-nowrap items-center gap-x-3 px-1 text-2xs leading-4 tabular-nums text-muted-foreground sm:gap-x-4 sm:text-xs"
    >
      {composerMetricOrder.map((metric) => {
        const Icon = icons[metric];
        const actionable =
          (metric === "fiveHour" || metric === "weekly") && canRefresh && !!props.instanceId;
        const label = m(composerMetricLabels[metric]);
        const detail =
          metric === "context"
            ? formatComposerContextRange(metrics.contextUsedTokens, metrics.contextLimitTokens)
            : metric === "fiveHour"
              ? formatQuotaResetTime(metrics.fiveHourResetsAt)
              : metric === "weekly"
                ? formatQuotaResetTime(metrics.weeklyResetsAt)
                : null;
        const tooltipLabel =
          detail !== null
            ? `${label} · ${detail}`
            : actionable
              ? `${label} · ${gt("Refresh")}`
              : label;
        return (
          <SharedTooltipTrigger
            key={metric}
            label={tooltipLabel}
            render={
              actionable ? (
                <button
                  type="button"
                  disabled={pending}
                  aria-busy={pending}
                  onClick={onRefresh}
                  className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm hover:text-foreground focus-visible:outline-ring disabled:opacity-60"
                />
              ) : (
                <span className="inline-flex items-center gap-1 whitespace-nowrap" />
              )
            }
          >
            <Icon aria-hidden="true" className="size-3 shrink-0" />
            <span className="sr-only">{label} </span>
            {formatComposerMetric(metric, metrics[metric])}
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}
