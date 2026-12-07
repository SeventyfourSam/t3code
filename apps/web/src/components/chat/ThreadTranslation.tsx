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
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useState } from "react";
import { cn } from "~/lib/utils";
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

function TranslationOrbitBadge({ retrying, label }: { retrying: boolean; label: string }) {
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span
          role="status"
          aria-label={label}
          className={cn(
            "relative inline-flex size-5 shrink-0 items-center justify-center rounded-full shadow-xs",
            retrying ? "bg-warning-surface text-warning" : "bg-info/15 text-info",
          )}
        />
      }
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0 animate-spin rounded-full border-2",
          retrying
            ? "border-warning/20 border-t-warning border-r-warning/50"
            : "border-info/20 border-t-info border-r-info/50",
        )}
      />
      <LanguagesIcon className="size-2.5 animate-pulse" />
    </SharedTooltipTrigger>
  );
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
  const isTranslating = Boolean(
    !translated &&
    entry &&
    (entry.status === "queued" ||
      entry.status === "working" ||
      entry.status === "retrying" ||
      entry.status === "failed"),
  );
  const isRetrying = entry?.status === "retrying" || entry?.status === "failed";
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
  ) : isTranslating ? (
    <TranslationOrbitBadge
      retrying={isRetrying}
      label={isRetrying ? gt("Retrying translation…") : gt("Translating…")}
    />
  ) : null;
  return {
    text,
    action,
    isClaude,
    showingTranslation: Boolean(showTranslated && translated),
    isTranslating,
  };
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

export function useTranslatedHtmlRender(
  target: ThreadTarget | null,
  itemId: TurnItemId | undefined,
  htmlRender: HtmlRenderReference,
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
  const translatedAttachmentId =
    parsed?.kind === "html_render" &&
    parsed.originalAttachmentId === htmlRender.attachmentId &&
    parsed.translatedAttachmentId
      ? parsed.translatedAttachmentId
      : undefined;
  const translatedTitle =
    parsed?.kind === "html_render" && parsed.originalAttachmentId === htmlRender.attachmentId
      ? (parsed.translatedTitle ?? htmlRender.title)
      : htmlRender.title;
  const showTranslated = preferTranslation ?? state?.enabled === true;
  const activeHtmlRender: HtmlRenderReference =
    showTranslated && translatedAttachmentId
      ? {
          ...htmlRender,
          attachmentId: translatedAttachmentId,
          title: translatedTitle,
        }
      : htmlRender;
  const toggleLabel = showTranslated ? gt("Show original") : gt("Show translation");
  const isTranslating = Boolean(
    !translatedAttachmentId &&
    entry &&
    (entry.status === "queued" ||
      entry.status === "working" ||
      entry.status === "retrying" ||
      entry.status === "failed"),
  );
  const isRetrying = entry?.status === "retrying" || entry?.status === "failed";
  const action = translatedAttachmentId ? (
    <SharedTooltipTrigger
      label={toggleLabel}
      side="left"
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="glass"
          aria-label={toggleLabel}
          onClick={() => setPreferTranslation(!showTranslated)}
        />
      }
    >
      <LanguagesIcon className="size-3.5" />
    </SharedTooltipTrigger>
  ) : isTranslating ? (
    <TranslationOrbitBadge
      retrying={isRetrying}
      label={isRetrying ? gt("Retrying translation…") : gt("Translating…")}
    />
  ) : null;
  return {
    htmlRender: activeHtmlRender,
    action,
    isTranslating,
    showingTranslation: Boolean(showTranslated && translatedAttachmentId),
  };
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

const EMPTY_PENDING_TRANSLATION_IDS: ReadonlySet<MessageId> = new Set();

function isPendingTranslationDelivery(delivery: string | null): boolean {
  return delivery === "pending" || delivery === "dispatching";
}

export function getPendingTranslationMessageIds(
  entries: ReadonlyArray<{ readonly id: string; readonly delivery: string | null }> | undefined,
): ReadonlySet<MessageId> {
  if (!entries || entries.length === 0) return EMPTY_PENDING_TRANSLATION_IDS;
  const ids = new Set<MessageId>();
  for (const entry of entries) {
    if (isPendingTranslationDelivery(entry.delivery)) {
      ids.add(MessageKey.make(entry.id));
    }
  }
  return ids.size > 0 ? ids : EMPTY_PENDING_TRANSLATION_IDS;
}

export function usePendingTranslationMessageIds(
  target: ThreadTarget | null,
): ReadonlySet<MessageId> {
  const { state } = useThreadTranslation(target);
  return getPendingTranslationMessageIds(state?.entries);
}

export function PendingTranslationMessages({ target }: { target: ThreadTarget }) {
  const gt = useGT();
  const { state } = useThreadTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  if (!state) return null;
  const pending = state.entries.filter((entry) => isPendingTranslationDelivery(entry.delivery));
  if (pending.length === 0) return null;
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane flex flex-col gap-3 py-2">
        {pending.map((entry) => {
          const retrying = entry.status === "retrying" || entry.status === "failed";
          return (
            <div key={entry.id} className="flex flex-col items-end gap-1.5">
              <div
                className={cn(
                  "max-w-[80%] min-w-0 rounded-2xl rounded-br-md border border-dashed bg-message p-3 text-sm leading-relaxed whitespace-pre-wrap break-words text-message-foreground opacity-80",
                  retrying ? "border-warning/50" : "border-info/45",
                )}
              >
                {entry.original}
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <TranslationOrbitBadge
                  retrying={retrying}
                  label={retrying ? gt("Retrying translation…") : gt("Translating…")}
                />
                {canOperate && entry.delivery === "pending" ? (
                  <button
                    type="button"
                    className="inline-flex h-4.5 cursor-pointer items-center rounded-full border border-border/80 px-1.5 text-2xs leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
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
                    <T>Cancel</T>
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
