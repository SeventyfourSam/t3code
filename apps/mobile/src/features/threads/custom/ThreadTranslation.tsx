import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  isClaudeTranslationInstance,
  MessageId,
  parseThreadTranslationPayload,
  runtimeRequestAnswerTranslationId,
  type EnvironmentId,
  type ThreadId,
  type TranslatedUserInputAnswerValue,
  type TurnItemId,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  getQuestionAnswerHistory,
  type userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { useServerConfigs, useThreadShell } from "../../../state/entities";
import { orchestrationEnvironment } from "../../../state/orchestration";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { QuestionAnswerHistory } from "../QuestionAnswerHistory";

type ThreadTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type TurnItemRef = {
  readonly threadId: ThreadId;
  readonly id: TurnItemId;
  readonly streaming?: boolean;
};

const FALSE_ATOM = Atom.make(false);

function useTranslation(
  target: ThreadTarget | null,
  messageIds: ReadonlyArray<MessageId> = [],
  itemIds: ReadonlyArray<TurnItemId> = [],
  enabled = true,
) {
  const configs = useServerConfigs();
  const shell = useThreadShell(target);
  const settings = target ? configs.get(target.environmentId)?.settings : undefined;
  const claude =
    shell &&
    settings &&
    isClaudeTranslationInstance(settings.providerInstances, shell.modelSelection.instanceId);
  const hasIds = messageIds.length > 0 || itemIds.length > 0;
  return useEnvironmentQuery(
    target && enabled && (!hasIds || (claude && settings.translation))
      ? orchestrationEnvironment.v2.translation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, messageIds: [...messageIds], itemIds: [...itemIds] },
        })
      : null,
  ).data;
}

function useTranslationControl(environmentId: EnvironmentId | null) {
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(
    environmentId ? control.permissionAtom(environmentId) : FALSE_ATOM,
  );
  const run = useAtomCommand(control);
  return {
    canOperate,
    dispatch: (threadId: ThreadId, action: Parameters<typeof run>[0]["input"]["action"]) => {
      if (environmentId) void run({ environmentId, input: { threadId, action } });
    },
  };
}

function TranslateToggleButton(props: {
  readonly showingOriginalLabel: boolean;
  readonly onPress: () => void;
  readonly pill?: boolean;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.showingOriginalLabel ? gt`Show original` : gt`Show translation`}
      hitSlop={8}
      className={
        props.pill
          ? "size-8 items-center justify-center rounded-full bg-subtle-strong active:opacity-60"
          : "size-7 items-center justify-center active:opacity-60"
      }
      onPress={props.onPress}
    >
      <SymbolView
        name={{ ios: "translate", android: "translate" }}
        size={15}
        tintColorClassName="accent-icon-subtle"
      />
    </Pressable>
  );
}

const readyPayload = (state: ReturnType<typeof useTranslation>, id: string | undefined) => {
  const entry = id ? state?.entries.find((candidate) => candidate.id === id) : undefined;
  return entry?.status === "ready" ? parseThreadTranslationPayload(entry.payload) : undefined;
};

function restoreAnswerValue(
  current: unknown,
  translated: TranslatedUserInputAnswerValue | undefined,
  original: TranslatedUserInputAnswerValue | undefined,
): unknown {
  if (translated === undefined || original === undefined) return current;
  if (
    typeof current === "string" &&
    typeof translated === "string" &&
    typeof original === "string"
  ) {
    if (current === translated) return original;
    return translated.length > 0 && current.startsWith(`${translated}\n\nAttached `)
      ? `${original}${current.slice(translated.length)}`
      : current;
  }
  if (
    Array.isArray(current) &&
    Array.isArray(translated) &&
    Array.isArray(original) &&
    current.length >= translated.length &&
    translated.every((value, index) => current[index] === value)
  ) {
    return [...original, ...current.slice(translated.length)];
  }
  return current;
}

function useTranslatedTextState(options: {
  readonly target: ThreadTarget | null;
  readonly messageId?: MessageId | undefined;
  readonly itemId?: TurnItemId | undefined;
  readonly original: string;
  readonly streaming?: boolean | undefined;
  readonly sent?: boolean | undefined;
}) {
  const gt = useGT();
  const targetId = options.messageId ?? options.itemId;
  const [override, setOverride] = useState<{ readonly id: string; readonly show: boolean } | null>(
    null,
  );
  const prefer = targetId !== undefined && override?.id === targetId ? override.show : null;
  const state = useTranslation(
    options.target,
    options.messageId ? [options.messageId] : [],
    options.itemId ? [options.itemId] : [],
    !options.streaming && targetId !== undefined,
  );
  const entry = state?.entries.find(
    (c) =>
      c.id === targetId &&
      (!options.sent || c.text === options.original || c.original === options.original),
  );
  const showTranslated = prefer ?? (!options.sent && state?.enabled === true);
  const text = showTranslated
    ? (entry?.text ?? options.original)
    : (entry?.original ?? options.original);
  const { canOperate, dispatch } = useTranslationControl(options.target?.environmentId ?? null);
  const action =
    entry?.text && targetId !== undefined ? (
      <TranslateToggleButton
        showingOriginalLabel={showTranslated}
        onPress={() => setOverride({ id: targetId, show: !showTranslated })}
      />
    ) : entry?.status === "failed" && canOperate && !options.sent && options.target ? (
      <Button
        size="compact"
        tone="text"
        label={gt`Retry translation`}
        onPress={() => dispatch(options.target!.threadId, { type: "retry", id: entry.id })}
      />
    ) : null;
  return { text, showingTranslation: Boolean(showTranslated && entry?.text), action };
}

function TranslatedMessage(props: {
  readonly target: ThreadTarget;
  readonly messageId: MessageId;
  readonly original: string;
  readonly streaming: boolean;
  readonly sent?: boolean | undefined;
  readonly children: (text: string, showingTranslation: boolean, action: ReactNode) => ReactNode;
}) {
  const { text, showingTranslation, action } = useTranslatedTextState(props);
  return props.children(text, showingTranslation, action);
}

export function renderTranslatedMessage(
  target: ThreadTarget,
  messageId: MessageId,
  original: string,
  streaming: boolean,
  children: (text: string, showingTranslation: boolean, action: ReactNode) => ReactNode,
  sent?: boolean,
) {
  return (
    <TranslatedMessage
      key={messageId}
      target={target}
      messageId={messageId}
      original={original}
      streaming={streaming}
      sent={sent}
    >
      {children}
    </TranslatedMessage>
  );
}

export function TranslatedTurnItem(props: {
  readonly environmentId: EnvironmentId;
  readonly item: TurnItemRef | null | undefined;
  readonly text: string;
  readonly render: (text: string) => ReactNode;
}) {
  const { text, action } = useTranslatedTextState({
    target: props.item
      ? { environmentId: props.environmentId, threadId: props.item.threadId }
      : null,
    itemId: props.item?.id,
    original: props.text,
    streaming: !props.text || props.item?.streaming,
  });
  return (
    <>
      {props.render(text)}
      {action}
    </>
  );
}

export function useTranslatedUserInputQuestions(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly pendingUserInput: {
    readonly itemId?: TurnItemId;
    readonly questions: ReadonlyArray<ThreadUserInputQuestion>;
  };
}) {
  const { itemId, questions } = props.pendingUserInput;
  const [prefer, setPrefer] = useState<boolean | null>(null);
  const state = useTranslation(props, [], itemId ? [itemId] : [], itemId !== undefined);
  const parsed = readyPayload(state, itemId);
  const qPayload = parsed?.kind === "user_input_questions" && parsed.translated ? parsed : null;
  const showTranslated = prefer ?? state?.enabled === true;
  const displayed =
    showTranslated && qPayload
      ? questions.map((q) => {
          const orig = qPayload.original[q.id];
          const tr = qPayload.translated![q.id];
          if (!orig || !tr || orig.question !== q.question) return q;
          return {
            ...q,
            header: tr.header,
            question: tr.question,
            options: q.options.map((opt, i) => {
              const origOpt = orig.options[i];
              const trOpt = tr.options[i];
              return !origOpt || !trOpt || origOpt.label !== opt.label
                ? opt
                : {
                    ...opt,
                    value: opt.value ?? opt.label.trim(),
                    label: trOpt.label,
                    description: trOpt.description,
                  };
            }),
          };
        })
      : questions;
  return {
    questions: displayed,
    action: qPayload ? (
      <TranslateToggleButton
        pill
        showingOriginalLabel={showTranslated}
        onPress={() => setPrefer(!showTranslated)}
      />
    ) : null,
  };
}

export function TranslatedQuestionAnswerHistory(props: {
  readonly environmentId: EnvironmentId;
  readonly item: TurnItemRef;
  readonly answer: UserInputAttachmentAnswerPayload;
  readonly questions?: ReturnType<typeof userInputRequestQuestions>;
}) {
  const messages = useMessages();
  const [preferEnglish, setPreferEnglish] = useState<boolean | null>(null);
  const answerMessageId = runtimeRequestAnswerTranslationId(props.answer.requestId);
  const state = useTranslation(
    { environmentId: props.environmentId, threadId: props.item.threadId },
    [answerMessageId],
    [props.item.id],
  );
  const rawQ = readyPayload(state, props.item.id);
  const rawA = readyPayload(state, answerMessageId);
  const qPayload = rawQ?.kind === "user_input_questions" && rawQ.translated ? rawQ : null;
  const aPayload = rawA?.kind === "user_input_answers" && rawA.translated ? rawA : null;
  const showEnglishAnswer = preferEnglish ?? false;
  const showTranslatedQuestion = preferEnglish !== null ? !preferEnglish : state?.enabled === true;

  let questionTextById = props.answer.questionTextById;
  if (showTranslatedQuestion && qPayload && questionTextById) {
    questionTextById = Object.fromEntries(
      Object.entries(questionTextById).map(([qId, qText]) => {
        const orig = qPayload.original[qId];
        const tr = qPayload.translated![qId];
        return [qId, orig && tr && orig.question === qText ? tr.question : qText];
      }),
    );
  }
  let answers = props.answer.answers;
  if (!showEnglishAnswer && aPayload) {
    answers = Object.fromEntries(
      Object.entries(answers).map(([qId, current]) => [
        qId,
        restoreAnswerValue(current, aPayload.translated![qId], aPayload.original[qId]),
      ]),
    );
  }
  const { entries } = getQuestionAnswerHistory(
    { ...props.answer, ...(questionTextById === undefined ? {} : { questionTextById }), answers },
    props.questions,
    messages,
  );
  return (
    <>
      <QuestionAnswerHistory environmentId={props.environmentId} entries={entries} />
      {qPayload || aPayload ? (
        <View className="ms-8 pt-2">
          <TranslateToggleButton
            showingOriginalLabel={showEnglishAnswer}
            onPress={() => setPreferEnglish(!showEnglishAnswer)}
          />
        </View>
      ) : null}
    </>
  );
}

export function ThreadTranslationSettingRow(props: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId?: ThreadId;
}) {
  const gt = useGT();
  const target =
    props.environmentId && props.threadId
      ? { environmentId: props.environmentId, threadId: props.threadId }
      : null;
  const state = useTranslation(target);
  const { canOperate, dispatch } = useTranslationControl(props.environmentId);
  if (!target || !canOperate || !state?.available) return null;
  const label = gt`Auto-translate conversation`;
  return (
    <View className="ml-4 min-h-[48px] flex-row items-center justify-between gap-2 border-b border-border-subtle pr-3.5 py-2">
      <Text className="shrink text-base text-foreground" numberOfLines={1}>
        {label}
      </Text>
      <ThemedSwitch
        accessibilityHint={state.enabled ? gt`Turn translation off` : gt`Turn translation on`}
        accessibilityLabel={label}
        onValueChange={() =>
          dispatch(target.threadId, { type: "setEnabled", enabled: !state.enabled })
        }
        value={state.enabled}
      />
    </View>
  );
}

export function ThreadTranslationControls(target: ThreadTarget) {
  const gt = useGT();
  const state = useTranslation(target);
  const { canOperate, dispatch } = useTranslationControl(target.environmentId);
  const pending = state?.entries.filter(
    (entry) => entry.delivery === "pending" || entry.delivery === "dispatching",
  );
  if (!pending?.length) return null;
  return (
    <View className="gap-1 px-2">
      {pending.map((entry) => (
        <View key={entry.id} className="flex-row items-center gap-1">
          <View className="min-w-0 flex-1">
            <Text className="text-xs text-foreground-muted">
              {entry.status === "retrying"
                ? gt`Retrying translation…`
                : gt`Translating before sending…`}
            </Text>
            <Text numberOfLines={1} className="text-xs">
              {entry.original}
            </Text>
          </View>
          {canOperate && entry.delivery === "pending" ? (
            <Button
              size="compact"
              tone="text"
              label={gt`Cancel send`}
              onPress={() =>
                dispatch(target.threadId, { type: "cancel", messageId: MessageId.make(entry.id) })
              }
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}
