import {
  composerMetricLabels,
  composerMetricOrder,
  composerQuotaMetrics,
  composerTurnMetrics,
  formatComposerContextRange,
  formatComposerMetric,
  formatQuotaResetTime,
} from "@t3tools/client-runtime/state/composer-metrics";
import type {
  EnvironmentId,
  ModelSelection,
  ScopedThreadRef,
  ServerConfig,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useNowMinuteMs } from "../../lib/clock";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

const icons = {
  context: "chart.pie",
  cache: "cylinder",
  speed: "speedometer",
  fiveHour: "clock",
  weekly: "calendar",
} as const;

export function ComposerMetrics(props: {
  compactWidth: number | undefined;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  selection: ModelSelection;
  config: ServerConfig | null;
}) {
  const m = useMessages();
  const now = useNowMinuteMs();
  const structure = useQuietThreadStructure(props.threadRef);
  const { instanceId, model } = props.selection;
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(props.environmentId),
  );
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, "Refresh usage limits");
  const [pending, setPending] = useState(false);
  const onRefresh = async () => {
    if (pending || !canRefresh) return;
    setPending(true);
    try {
      await refresh({ environmentId: props.environmentId, input: { instanceId, usageOnly: true } });
    } finally {
      setPending(false);
    }
  };
  const metrics = {
    ...composerTurnMetrics(structure?.projection, instanceId, model),
    ...composerQuotaMetrics(
      instanceId,
      model,
      props.config?.providers ?? [],
      props.config?.usageLimitSources ?? [],
      now,
    ),
  };
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      className="min-w-0"
      style={
        props.compactWidth === undefined
          ? { flex: 1 }
          : { width: props.compactWidth, flexGrow: 0, flexShrink: 1 }
      }
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: "center",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 4,
      }}
    >
      {composerMetricOrder.map((metric) => {
        const value = formatComposerMetric(metric, metrics[metric]);
        const actionable = canRefresh && (metric === "fiveHour" || metric === "weekly");
        const detail =
          metric === "context"
            ? formatComposerContextRange(metrics.contextUsedTokens, metrics.contextLimitTokens)
            : metric === "fiveHour"
              ? formatQuotaResetTime(metrics.fiveHourResetsAt)
              : metric === "weekly"
                ? formatQuotaResetTime(metrics.weeklyResetsAt)
                : null;
        const metricLabel = m(composerMetricLabels[metric]);
        const Item = actionable ? Pressable : View;
        return (
          <Item
            key={metric}
            {...(actionable
              ? {
                  onPress: onRefresh,
                  accessibilityRole: "button" as const,
                  disabled: pending,
                  accessibilityState: { busy: pending },
                  hitSlop: 5,
                }
              : {})}
            accessible
            accessibilityLabel={
              (detail !== null ? `${metricLabel} · ${detail}` : metricLabel) + " " + value
            }
            className="flex-row items-center gap-1"
          >
            <SymbolView name={icons[metric]} size={12} tintColorClassName="accent-icon-subtle" />
            <AppText className="text-2xs tabular-nums text-foreground-muted">{value}</AppText>
          </Item>
        );
      })}
    </ScrollView>
  );
}
