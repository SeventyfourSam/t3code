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
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  IDLE_COMPACTION_TEXT,
  MessageId,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { useGT, useMessages } from "gt-react-native";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { serverEnvironment } from "../../state/server";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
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

function mobileTextClass(tone: ComposerMetricTone): string {
  switch (tone) {
    case "warning":
      return "text-2xs tabular-nums text-warning-foreground";
    case "danger":
      return "text-2xs tabular-nums font-t3-medium text-danger-foreground";
    case "suggest":
      return "text-2xs tabular-nums font-t3-bold text-danger-foreground";
    default:
      return "text-2xs tabular-nums text-foreground-muted";
  }
}

function mobileTintClass(tone: ComposerMetricTone): string {
  switch (tone) {
    case "warning":
      return "accent-warning-foreground";
    case "danger":
    case "suggest":
      return "accent-danger-foreground";
    default:
      return "accent-icon-subtle";
  }
}

export function ComposerMetrics(props: {
  compactWidth: number | undefined;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  selection: ModelSelection;
  config: ServerConfig | null;
  canOperateThread?: boolean;
  isRunning?: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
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
    await refresh({ environmentId: props.environmentId, input: { instanceId, usageOnly: true } })
      .catch(() => undefined)
      .finally(() => {
        setPending(false);
      });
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

  const provider = props.config?.providers.find((entry) => entry.instanceId === instanceId);
  const supportsCompact = Boolean(
    provider?.slashCommands.some((command) => command.name === "compact"),
  );
  const canCompact =
    Boolean(props.threadRef) &&
    props.canOperateThread !== false &&
    !props.isRunning &&
    supportsCompact;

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

  const onPressCompact = () => {
    const threadRef = props.threadRef;
    if (!canCompact || !threadRef) return;
    const detailLines = [
      contextRange !== null
        ? gt(
            "Current context usage is {range}. Compaction summarizes earlier turns and clears old tool outputs and images from the active window.",
            { range: contextRange },
          )
        : gt(
            "Compaction summarizes earlier turns and clears old tool outputs and images from the active window.",
          ),
      ...(activeImagesSummary !== null ? [activeImagesSummary] : []),
      ...(metrics.compactionAdvice !== null
        ? [gt("Evaluation note: {reason}", { reason: metrics.compactionAdvice.reason })]
        : []),
    ];
    Alert.alert(gt("Compact conversation context?"), detailLines.join("\n\n"), [
      { text: gt("Cancel"), style: "cancel" },
      {
        text: gt("Compact"),
        style: "destructive",
        onPress: () => {
          const nowIso = new Date().toISOString();
          const rand = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          void enqueueThreadOutboxMessage({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
            messageId: MessageId.make(`mobile-compact:${rand}`),
            commandId: CommandId.make(`mobile-compact:${rand}`),
            text: IDLE_COMPACTION_TEXT,
            attachments: [],
            modelSelection: props.selection,
            runtimeMode: structure?.projection?.thread.runtimeMode ?? "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: nowIso,
          });
        },
      },
    ]);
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
        const tone = resolveComposerMetricTone(metric, metrics);
        const value =
          metric === "context"
            ? formatComposerMetric("context", metrics.contextUsedTokens)
            : formatComposerMetric(metric, metrics[metric]);
        const isQuotaRefresh = canRefresh && (metric === "fiveHour" || metric === "weekly");
        const isContextButton = metric === "context" && supportsCompact && Boolean(props.threadRef);
        const actionable = isQuotaRefresh || isContextButton;
        const detail =
          metric === "context"
            ? [contextRange, activeImagesSummary, metrics.compactionAdvice?.reason ?? null]
                .filter((part): part is string => part !== null)
                .join(" · ") || null
            : metric === "fiveHour"
              ? formatQuotaResetTime(metrics.fiveHourResetsAt)
              : metric === "weekly"
                ? formatQuotaResetTime(metrics.weeklyResetsAt)
                : null;
        const metricLabel = m(composerMetricLabels[metric]);
        const Item = actionable ? Pressable : View;
        const suggestPill = metric === "context" && tone === "suggest";
        return (
          <Item
            key={metric}
            {...(actionable
              ? {
                  onPress: isContextButton ? onPressCompact : onRefresh,
                  accessibilityRole: "button" as const,
                  disabled: isContextButton ? !canCompact : pending,
                  accessibilityState: isQuotaRefresh
                    ? { busy: pending }
                    : { disabled: !canCompact },
                  hitSlop: 5,
                }
              : {})}
            accessible
            accessibilityLabel={
              (detail !== null ? `${metricLabel} · ${detail}` : metricLabel) + " " + value
            }
            className={
              suggestPill
                ? "flex-row items-center gap-1 rounded-full bg-danger px-1.5 py-0.5"
                : "flex-row items-center gap-1"
            }
          >
            <SymbolView name={icons[metric]} size={12} tintColorClassName={mobileTintClass(tone)} />
            <AppText className={mobileTextClass(tone)}>{value}</AppText>
          </Item>
        );
      })}
    </ScrollView>
  );
}
