import { useAtomValue } from "@effect/atom-react";
import {
  isClaudeTranslationInstance,
  MessageId,
  type EnvironmentId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useServerConfigs, useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

type ThreadTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

function useTranslation(
  target: ThreadTarget,
  messageId?: MessageId,
  itemId?: TurnItemId,
  enabled = true,
) {
  const configs = useServerConfigs();
  const shell = useThreadShell(target);
  const config = target ? configs.get(target.environmentId)?.settings : undefined;
  const claude =
    shell &&
    config &&
    isClaudeTranslationInstance(config.providerInstances, shell.modelSelection.instanceId);
  return useEnvironmentQuery(
    enabled && ((!messageId && !itemId) || (claude && config.translation))
      ? orchestrationEnvironment.v2.translation({
          environmentId: target.environmentId,
          input: {
            threadId: target.threadId,
            messageIds: messageId ? [messageId] : [],
            itemIds: itemId ? [itemId] : [],
          },
        })
      : null,
  ).data;
}

export function TranslatedThreadText(
  props: ThreadTarget & {
    readonly messageId?: MessageId;
    readonly itemId?: TurnItemId;
    readonly original: string;
    readonly streaming?: boolean;
    readonly sent?: boolean;
    readonly children: (text: string, showingTranslation: boolean, action: ReactNode) => ReactNode;
  },
) {
  const gt = useGT();
  const [preferTranslation, setPreferTranslation] = useState<boolean | null>(null);
  const state = useTranslation(props, props.messageId, props.itemId, !props.streaming);
  const entry = state?.entries.find(
    (candidate) =>
      candidate.id === (props.messageId ?? props.itemId) &&
      (!props.sent || candidate.text === props.original || candidate.original === props.original),
  );
  const showTranslated = preferTranslation ?? (!props.sent && state?.enabled === true);
  const text = showTranslated
    ? (entry?.text ?? props.original)
    : (entry?.original ?? props.original);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(props.environmentId));
  const run = useAtomCommand(control);
  const action = entry?.text ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={showTranslated ? gt("Show original") : gt("Show translation")}
      hitSlop={8}
      className="size-7 items-center justify-center active:opacity-60"
      onPress={() => setPreferTranslation(!showTranslated)}
    >
      <SymbolView
        name={{ ios: "translate", android: "translate" }}
        size={15}
        tintColorClassName="accent-icon-subtle"
      />
    </Pressable>
  ) : entry?.status === "failed" && canOperate && !props.sent ? (
    <Button
      size="compact"
      tone="text"
      label={gt("Retry translation")}
      onPress={() =>
        void run({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, action: { type: "retry", id: entry.id } },
        })
      }
    />
  ) : null;
  return props.children(text, Boolean(showTranslated && entry?.text), action);
}

export function useThreadTranslationToggle(target: ThreadTarget) {
  const state = useTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!canOperate || !state?.available) return null;
  return {
    enabled: state.enabled,
    toggle: () =>
      void run({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          action: { type: "setEnabled", enabled: !state.enabled },
        },
      }),
  };
}

export function ThreadTranslationControls(target: ThreadTarget) {
  const gt = useGT();
  const state = useTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!state) return null;
  const pending = state.entries.filter(
    (entry) => entry.delivery === "pending" || entry.delivery === "dispatching",
  );
  if (pending.length === 0) return null;
  return (
    <View className="gap-1 px-2">
      {pending.map((entry) => (
        <View key={entry.id} className="flex-row items-center gap-1">
          <View className="min-w-0 flex-1">
            <Text className="text-xs text-foreground-muted">
              {entry.status === "retrying"
                ? gt("Retrying translation…")
                : gt("Translating before sending…")}
            </Text>
            <Text numberOfLines={1} className="text-xs">
              {entry.original}
            </Text>
          </View>
          {canOperate && entry.delivery === "pending" ? (
            <Button
              size="compact"
              tone="text"
              label={gt("Cancel send")}
              onPress={() =>
                void run({
                  environmentId: target.environmentId,
                  input: {
                    threadId: target.threadId,
                    action: { type: "cancel", messageId: MessageId.make(entry.id) },
                  },
                })
              }
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}
