import { useAtomValue } from "@effect/atom-react";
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
  messageIds: ReadonlyArray<MessageId> = [],
  itemIds: ReadonlyArray<TurnItemId> = [],
  enabled = true,
) {
  const configs = useServerConfigs();
  const shell = useThreadShell(target);
  const config = target ? configs.get(target.environmentId)?.settings : undefined;
  const claude =
    shell &&
    config &&
    isClaudeTranslationInstance(config.providerInstances, shell.modelSelection.instanceId);
  const hasIds = messageIds.length > 0 || itemIds.length > 0;
  return useEnvironmentQuery(
    enabled && (!hasIds || (claude && config.translation))
      ? orchestrationEnvironment.v2.translation({
          environmentId: target.environmentId,
          input: {
            threadId: target.threadId,
            messageIds: [...messageIds],
            itemIds: [...itemIds],
          },
        })
      : null,
  ).data;
}

function restoreTranslatedAnswerValue(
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
    if (translated.length > 0 && current.startsWith(`${translated}\n\nAttached `)) {
      return `${original}${current.slice(translated.length)}`;
    }
    return current;
  }
  if (Array.isArray(current) && Array.isArray(translated) && Array.isArray(original)) {
    if (
      current.length >= translated.length &&
      translated.every((value, index) => current[index] === value)
    ) {
      return [...original, ...current.slice(translated.length)];
    }
  }
  return current;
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
  const state = useTranslation(
    props,
    props.messageId ? [props.messageId] : [],
    props.itemId ? [props.itemId] : [],
    !props.streaming,
  );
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

export function useTranslatedUserInputQuestions(
  target: ThreadTarget,
  itemId: TurnItemId | undefined,
  questions: ReadonlyArray<ThreadUserInputQuestion>,
) {
  const gt = useGT();
  const [preferTranslation, setPreferTranslation] = useState<boolean | null>(null);
  const state = useTranslation(target, [], itemId ? [itemId] : [], itemId !== undefined);
  const entry = itemId ? state?.entries.find((candidate) => candidate.id === itemId) : undefined;
  const parsed =
    entry?.status === "ready" ? parseThreadTranslationPayload(entry.payload) : undefined;
  const translatedRecord = parsed?.kind === "user_input_questions" ? parsed.translated : undefined;
  const originalRecord = parsed?.kind === "user_input_questions" ? parsed.original : undefined;
  const showTranslated = preferTranslation ?? state?.enabled === true;
  const displayedQuestions =
    showTranslated && translatedRecord && originalRecord
      ? questions.map((question) => {
          const orig = originalRecord[question.id];
          const tr = translatedRecord[question.id];
          if (!orig || !tr || orig.question !== question.question) return question;
          return {
            ...question,
            header: tr.header,
            question: tr.question,
            options: question.options.map((option, index) => {
              const origOpt = orig.options[index];
              const trOpt = tr.options[index];
              if (!origOpt || !trOpt || origOpt.label !== option.label) return option;
              return {
                ...option,
                value: option.value ?? option.label.trim(),
                label: trOpt.label,
                description: trOpt.description,
              };
            }),
          };
        })
      : questions;
  const action = translatedRecord ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={showTranslated ? gt("Show original") : gt("Show translation")}
      hitSlop={8}
      className="size-8 items-center justify-center rounded-full bg-subtle-strong active:opacity-60"
      onPress={() => setPreferTranslation(!showTranslated)}
    >
      <SymbolView
        name={{ ios: "translate", android: "translate" }}
        size={15}
        tintColorClassName="accent-icon-subtle"
      />
    </Pressable>
  ) : null;
  return { questions: displayedQuestions, action };
}

export function useTranslatedQuestionAnswer(
  target: ThreadTarget | null,
  itemId: TurnItemId | undefined,
  answer: UserInputAttachmentAnswerPayload,
) {
  const gt = useGT();
  const [preferTranslatedAnswer, setPreferTranslatedAnswer] = useState<boolean | null>(null);
  const answerMessageId = runtimeRequestAnswerTranslationId(answer.requestId);
  const state = useTranslation(
    target ?? { environmentId: "" as EnvironmentId, threadId: "" as ThreadId },
    [answerMessageId],
    itemId ? [itemId] : [],
    target !== null,
  );
  const questionEntry = itemId
    ? state?.entries.find((candidate) => candidate.id === itemId)
    : undefined;
  const answerEntry = state?.entries.find((candidate) => candidate.id === answerMessageId);
  const questionPayload =
    questionEntry?.status === "ready"
      ? parseThreadTranslationPayload(questionEntry.payload)
      : undefined;
  const answerPayload =
    answerEntry?.status === "ready"
      ? parseThreadTranslationPayload(answerEntry.payload)
      : undefined;
  const hasTranslatedQuestion =
    questionPayload?.kind === "user_input_questions" && questionPayload.translated !== undefined;
  const hasTranslatedAnswer =
    answerPayload?.kind === "user_input_answers" && answerPayload.translated !== undefined;
  const showEnglishAnswer = preferTranslatedAnswer ?? false;
  const showTranslatedQuestion =
    preferTranslatedAnswer !== null ? !preferTranslatedAnswer : state?.enabled === true;

  let questionTextById = answer.questionTextById;
  if (
    showTranslatedQuestion &&
    hasTranslatedQuestion &&
    answer.questionTextById &&
    questionPayload.kind === "user_input_questions" &&
    questionPayload.translated
  ) {
    const next: Record<string, string> = { ...answer.questionTextById };
    for (const [qId, qText] of Object.entries(answer.questionTextById)) {
      const orig = questionPayload.original[qId];
      const tr = questionPayload.translated[qId];
      if (orig && tr && orig.question === qText) next[qId] = tr.question;
    }
    questionTextById = next;
  }

  let answers = answer.answers;
  if (
    !showEnglishAnswer &&
    hasTranslatedAnswer &&
    answerPayload.kind === "user_input_answers" &&
    answerPayload.translated
  ) {
    const next: Record<string, unknown> = { ...answer.answers };
    for (const [qId, current] of Object.entries(answer.answers)) {
      next[qId] = restoreTranslatedAnswerValue(
        current,
        answerPayload.translated[qId],
        answerPayload.original[qId],
      );
    }
    answers = next;
  }

  const hasToggle = hasTranslatedQuestion || hasTranslatedAnswer;
  const action = hasToggle ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={showEnglishAnswer ? gt("Show original") : gt("Show translation")}
      hitSlop={8}
      className="size-7 items-center justify-center active:opacity-60"
      onPress={() => setPreferTranslatedAnswer(!showEnglishAnswer)}
    >
      <SymbolView
        name={{ ios: "translate", android: "translate" }}
        size={15}
        tintColorClassName="accent-icon-subtle"
      />
    </Pressable>
  ) : null;

  return {
    answer: {
      ...answer,
      ...(questionTextById === undefined ? {} : { questionTextById }),
      answers,
    },
    action,
  };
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
