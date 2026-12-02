import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  MessageId,
  ThreadId,
  TurnItemId,
  UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import {
  isClaudeTranslationInstance,
  MessageId as MessageKey,
  parseThreadTranslationPayload,
  runtimeRequestAnswerTranslationId,
  type TranslatedUserInputAnswerValue,
} from "@t3tools/contracts";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useState } from "react";
import { useServerConfigs, useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

type ThreadTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

function useThreadTranslation(
  target: ThreadTarget | null,
  messageIds: ReadonlyArray<MessageId> = [],
  itemIds: ReadonlyArray<TurnItemId> = [],
) {
  const configs = useServerConfigs();
  const shell = useThreadShell(target);
  const config = target ? configs.get(target.environmentId)?.settings : undefined;
  const claude =
    shell &&
    config &&
    isClaudeTranslationInstance(config.providerInstances, shell.modelSelection.instanceId);
  const hasIds = messageIds.length > 0 || itemIds.length > 0;
  const state = useEnvironmentQuery(
    target && (!hasIds || (claude && config.translation))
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
  return { state, isClaude: Boolean(claude) };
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

export function useTranslatedText(
  target: ThreadTarget | null,
  source: { readonly messageId: MessageId } | { readonly itemId: TurnItemId },
  original: string,
  sent = false,
) {
  const gt = useGT();
  const [preferTranslation, setPreferTranslation] = useState<boolean | null>(null);
  const messageId = "messageId" in source ? source.messageId : undefined;
  const itemId = "itemId" in source ? source.itemId : undefined;
  const { state, isClaude } = useThreadTranslation(
    target,
    messageId ? [messageId] : [],
    itemId ? [itemId] : [],
  );
  const entry = state?.entries.find((candidate) => candidate.id === (messageId ?? itemId));
  const current =
    !sent || entry?.text === original || entry?.original === original ? entry : undefined;
  const translated = current?.text;
  const sentOriginal = current?.original;
  const showTranslated = preferTranslation ?? (!sent && state?.enabled === true);
  const text = showTranslated ? (translated ?? original) : (sentOriginal ?? original);
  const toggleLabel = showTranslated ? gt("Show original") : gt("Show translation");
  const action = translated ? (
    <SharedTooltipTrigger
      label={toggleLabel}
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-label={toggleLabel}
          onClick={() => setPreferTranslation(!showTranslated)}
        />
      }
    >
      <LanguagesIcon className="size-3" />
    </SharedTooltipTrigger>
  ) : target && entry?.status === "failed" && !sent ? (
    <RetryTranslation target={target} id={entry.id} />
  ) : null;
  return { text, action, isClaude, showingTranslation: Boolean(showTranslated && translated) };
}

export function useTranslatedUserInputQuestions(
  target: ThreadTarget | null,
  itemId: TurnItemId | undefined,
  questions: ReadonlyArray<ThreadUserInputQuestion>,
) {
  const gt = useGT();
  const [preferTranslation, setPreferTranslation] = useState<boolean | null>(null);
  const { state } = useThreadTranslation(
    target && itemId ? target : null,
    [],
    itemId ? [itemId] : [],
  );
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
                value: option.value ?? option.label,
                label: trOpt.label,
                description: trOpt.description,
              };
            }),
          };
        })
      : questions;
  const toggleLabel = showTranslated ? gt("Show original") : gt("Show translation");
  const action = translatedRecord ? (
    <SharedTooltipTrigger
      label={toggleLabel}
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-label={toggleLabel}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setPreferTranslation(!showTranslated);
          }}
        />
      }
    >
      <LanguagesIcon className="size-3" />
    </SharedTooltipTrigger>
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
  const { state } = useThreadTranslation(target, [answerMessageId], itemId ? [itemId] : []);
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
  const toggleLabel = showEnglishAnswer ? gt("Show original") : gt("Show translation");
  const action = hasToggle ? (
    <SharedTooltipTrigger
      label={toggleLabel}
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-label={toggleLabel}
          onClick={() => setPreferTranslatedAnswer(!showEnglishAnswer)}
        />
      }
    >
      <LanguagesIcon className="size-3" />
    </SharedTooltipTrigger>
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

function RetryTranslation({ target, id }: { target: ThreadTarget; id: string }) {
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!canOperate) return null;
  return (
    <Button
      size="xs"
      variant="ghost"
      onClick={() =>
        void run({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, action: { type: "retry", id } },
        })
      }
    >
      <T>Retry translation</T>
    </Button>
  );
}

export function useThreadTranslationToggle(target: ThreadTarget) {
  const { state } = useThreadTranslation(target);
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

export function ThreadTranslationControls({ target }: { target: ThreadTarget }) {
  const { state } = useThreadTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!state) return null;
  const pending = state.entries.filter(
    (entry) => entry.delivery === "pending" || entry.delivery === "dispatching",
  );
  if (pending.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1 pb-1">
      {pending.map((entry) => (
        <div
          key={entry.id}
          className="flex w-full min-w-0 items-center gap-2 text-xs"
          role="status"
        >
          <span className="shrink-0 text-muted-foreground">
            {entry.status === "retrying" ? (
              <T>Retrying translation…</T>
            ) : (
              <T>Translating before sending…</T>
            )}
          </span>
          <span className="min-w-0 truncate">{entry.original}</span>
          {canOperate && entry.delivery === "pending" ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void run({
                  environmentId: target.environmentId,
                  input: {
                    threadId: target.threadId,
                    action: { type: "cancel", messageId: MessageKey.make(entry.id) },
                  },
                })
              }
            >
              <T>Cancel send</T>
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
