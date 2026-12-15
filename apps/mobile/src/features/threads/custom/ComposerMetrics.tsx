/**
 * Horizontal scrollable mobile composer telemetry bar (context, cache, speed, 5h/7d quotas) with
 * tap-to-refresh quotas and tap-to-compact confirmation alert. Mounted by `ThreadComposer.tsx`;
 * consumes `@t3tools/client-runtime/state/composer-metrics` and stays React Compiler compatible.
 */
import { useAtomValue } from "@effect/atom-react";
import * as CM from "@t3tools/client-runtime/state/composer-metrics";
import * as C from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { useNowMinuteMs } from "../../../lib/clock";
import { serverEnvironment } from "../../../state/server";
import { enqueueThreadOutboxMessage } from "../../../state/thread-outbox";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useQuietThreadStructure } from "../../../state/use-thread-detail";

const ICONS = {
  context: "chart.pie",
  cache: "cylinder",
  speed: "speedometer",
  fiveHour: "clock",
  weekly: "calendar",
} as const;
const TONES = {
  normal: ["text-foreground-muted", "accent-icon-subtle"],
  warning: ["text-warning-foreground", "accent-warning-foreground"],
  danger: ["font-t3-medium text-danger-foreground", "accent-danger-foreground"],
  suggest: ["font-t3-bold text-danger-foreground", "accent-danger-foreground"],
} as const;

export function ComposerMetrics(p: {
  compactWidth?: number;
  selection: C.ModelSelection;
  isRunning?: boolean;
  composer: {
    readonly environmentId: C.EnvironmentId;
    readonly metricsThreadRef: C.ScopedThreadRef | null;
    readonly serverConfig: C.ServerConfig | null;
    readonly canOperateThread?: boolean;
  };
}) {
  const { environmentId, metricsThreadRef: ref, serverConfig: cfg, canOperateThread } = p.composer;
  const m = useMessages();
  const gt = useGT();
  const now = useNowMinuteMs();
  const structure = useQuietThreadStructure(ref);
  const { instanceId, model } = p.selection;
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, "Refresh usage limits");
  const [pending, setPending] = useState(false);

  const onRefresh = () => {
    if (pending || !canRefresh) return;
    setPending(true);
    void refresh({ environmentId, input: { instanceId, usageOnly: true } })
      .catch(() => undefined)
      .finally(() => setPending(false));
  };

  const metrics = {
    ...CM.composerTurnMetrics(structure?.projection, instanceId, model),
    ...CM.composerQuotaMetrics(
      instanceId,
      model,
      cfg?.providers ?? [],
      cfg?.usageLimitSources ?? [],
      now,
    ),
  };
  const hasCompact =
    Boolean(ref) &&
    Boolean(
      cfg?.providers
        .find((e) => e.instanceId === instanceId)
        ?.slashCommands.some((c) => c.name === "compact"),
    );
  const canCompact = hasCompact && canOperateThread !== false && !p.isRunning;
  const range = CM.formatComposerContextRange(
    metrics.contextUsedTokens,
    metrics.contextLimitTokens,
  );
  const imgSize = CM.formatComposerByteSize(metrics.activeImageBytes);
  const activeImages =
    metrics.activeImageCount && metrics.activeImageCount > 0
      ? imgSize !== null
        ? gt`Active images: ${{ count: metrics.activeImageCount }} (~${{ size: imgSize }}/turn)`
        : gt`Active images: ${{ count: metrics.activeImageCount }}`
      : null;

  // Enqueues `IDLE_COMPACTION_TEXT` through the mobile thread outbox so offline/reconnecting devices
  // deliver manual compaction through the same durable queue as normal turns.
  const onPressCompact = () => {
    if (!canCompact || !ref) return;
    Alert.alert(
      gt`Compact conversation context?`,
      [
        range !== null
          ? gt`Current context usage is ${{ range }}. Compaction summarizes earlier turns and clears old tool outputs and images from the active window.`
          : gt`Compaction summarizes earlier turns and clears old tool outputs and images from the active window.`,
        activeImages,
        metrics.compactionAdvice
          ? gt`Evaluation note: ${{ reason: metrics.compactionAdvice.reason }}`
          : null,
      ]
        .filter(Boolean)
        .join("\n\n"),
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Compact`,
          style: "destructive",
          onPress: () => {
            const id = `mobile-compact:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            void enqueueThreadOutboxMessage({
              ...ref,
              messageId: C.MessageId.make(id),
              commandId: C.CommandId.make(id),
              text: C.IDLE_COMPACTION_TEXT,
              attachments: [],
              modelSelection: p.selection,
              runtimeMode: structure?.projection?.thread.runtimeMode ?? "full-access",
              interactionMode: C.DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: new Date().toISOString(),
            });
          },
        },
      ],
    );
  };

  const detailByMetric = {
    context: [range, activeImages, metrics.compactionAdvice?.reason].filter(Boolean).join(" · "),
    cache: null,
    speed: null,
    fiveHour: CM.formatQuotaResetTime(metrics.fiveHourResetsAt),
    weekly: CM.formatQuotaResetTime(metrics.weeklyResetsAt),
  };

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      className="min-w-0"
      style={
        p.compactWidth === undefined
          ? { flex: 1 }
          : { width: p.compactWidth, flexGrow: 0, flexShrink: 1 }
      }
      contentContainerClassName="flex-grow items-center justify-center gap-2.5 px-1"
    >
      {CM.composerMetricOrder.map((metric) => {
        const tone = CM.resolveComposerMetricTone(metric, metrics);
        const [textClass, tintClass] = TONES[tone];
        const value = CM.formatComposerMetric(
          metric,
          metric === "context" ? metrics.contextUsedTokens : metrics[metric],
        );
        const isQuota = canRefresh && (metric === "fiveHour" || metric === "weekly");
        const isCompact = metric === "context" && hasCompact;
        const actionable = isQuota || isCompact;
        const detail = detailByMetric[metric];
        const label = m(CM.composerMetricLabels[metric]);
        const Item = actionable ? Pressable : View;
        return (
          <Item
            key={metric}
            {...(actionable
              ? {
                  onPress: isCompact ? onPressCompact : onRefresh,
                  accessibilityRole: "button" as const,
                  disabled: isCompact ? !canCompact : pending,
                  accessibilityState: isQuota ? { busy: pending } : { disabled: !canCompact },
                  hitSlop: 5,
                }
              : {})}
            accessible
            accessibilityLabel={`${detail ? `${label} · ${detail}` : label} ${value}`}
            className={`flex-row items-center gap-1${metric === "context" && tone === "suggest" ? " rounded-full bg-danger px-1.5 py-0.5" : ""}`}
          >
            <SymbolView name={ICONS[metric]} size={12} tintColorClassName={tintClass} />
            <AppText className={`text-2xs tabular-nums ${textClass}`}>{value}</AppText>
          </Item>
        );
      })}
    </ScrollView>
  );
}
