import { useAtomValue } from "@effect/atom-react";
import { providerTextColor } from "@t3tools/client-runtime/custom/provider-text-color";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  isClaudeTranslationInstance,
  MessageId as MessageKey,
  parseThreadTranslationPayload,
  runtimeRequestAnswerTranslationId,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
  type ThreadTranslationEntry,
  type TranslatedUserInputAnswerValue,
  type TurnItemId,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { useState, type ComponentProps, type CSSProperties } from "react";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { useServerConfigs, useThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { AssistantCitationSource } from "../AssistantCitationSource";

type ThreadTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const isActiveStatus = (s: string | undefined) =>
  s === "queued" || s === "working" || s === "retrying" || s === "failed";
const isRetryingStatus = (s: string | undefined) => s === "retrying" || s === "failed";
const isPendingDelivery = (d: string | null) => d === "pending" || d === "dispatching";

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
  const data = useEnvironmentQuery(
    target && (!hasIds || (claude && config.translation))
      ? orchestrationEnvironment.v2.translation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, messageIds: [...messageIds], itemIds: [...itemIds] },
        })
      : null,
  ).data;
  // Upstream tests mock useEnvironmentQuery with one payload for every query.
  return { state: data?.entries ? data : undefined, isClaude: Boolean(claude) };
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

const TranslationOrbitBadge = ({ retrying, label }: { retrying: boolean; label: string }) => (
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

const TranslationToggleButton = (props: {
  readonly label: string;
  readonly onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  readonly glass?: boolean;
}) => (
  <SharedTooltipTrigger
    label={props.label}
    {...(props.glass ? { side: "left" as const } : {})}
    render={
      <Button
        type="button"
        size={props.glass ? "icon-xs" : "xs"}
        variant={props.glass ? "glass" : "ghost-muted"}
        aria-label={props.label}
        onClick={props.onClick}
      />
    }
  >
    <LanguagesIcon className={props.glass ? "size-3.5" : "size-3"} />
  </SharedTooltipTrigger>
);

function renderStatusOrToggle(
  ready: boolean,
  entry: ThreadTranslationEntry | undefined,
  toggleLabel: string,
  statusLabel: string,
  onToggle: () => void,
  glass?: boolean,
) {
  const isTranslating = Boolean(!ready && isActiveStatus(entry?.status));
  const action = ready ? (
    <TranslationToggleButton label={toggleLabel} onClick={onToggle} {...(glass ? { glass } : {})} />
  ) : isTranslating ? (
    <TranslationOrbitBadge retrying={isRetryingStatus(entry?.status)} label={statusLabel} />
  ) : null;
  return { isTranslating, action };
}

const findReadyPayload = (
  entries: ReadonlyArray<ThreadTranslationEntry> | undefined,
  id: string | undefined,
) => {
  const entry = id ? entries?.find((candidate) => candidate.id === id) : undefined;
  return {
    entry,
    parsed: entry?.status === "ready" ? parseThreadTranslationPayload(entry.payload) : undefined,
  };
};

export function useTranslatedText(
  target: ThreadTarget | null,
  source: { readonly messageId: MessageId } | { readonly itemId: TurnItemId },
  original: string,
  options: boolean | { readonly sent?: boolean; readonly bypass?: boolean } = false,
) {
  const sent = typeof options === "boolean" ? options : options.sent === true;
  const bypass = typeof options === "object" && options.bypass === true;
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
  const showTranslated = preferTranslation ?? (!sent && state?.enabled === true);
  const status = renderStatusOrToggle(
    Boolean(translated),
    entry,
    showTranslated ? gt`Show original` : gt`Show translation`,
    isRetryingStatus(entry?.status) ? gt`Retrying translation…` : gt`Translating…`,
    () => setPreferTranslation(!showTranslated),
  );
  return {
    text: bypass
      ? original
      : showTranslated
        ? (translated ?? original)
        : (current?.original ?? original),
    action: bypass ? null : status.action,
    isClaude,
    showingTranslation: !bypass && Boolean(showTranslated && translated),
    isTranslating: !bypass && status.isTranslating,
  };
}

export function AssistantCitationOrTranslated({
  translated,
  children,
  ...props
}: ComponentProps<typeof AssistantCitationSource> & { readonly translated: boolean }) {
  return translated ? (
    children
  ) : (
    <AssistantCitationSource {...props}>{children}</AssistantCitationSource>
  );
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
  const { parsed } = findReadyPayload(state?.entries, itemId);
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
              return !origOpt || !trOpt || origOpt.label !== option.label
                ? option
                : {
                    ...option,
                    value: option.value ?? option.label,
                    label: trOpt.label,
                    description: trOpt.description,
                  };
            }),
          };
        })
      : questions;
  return {
    questions: displayedQuestions,
    action: translatedRecord ? (
      <TranslationToggleButton
        label={showTranslated ? gt`Show original` : gt`Show translation`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setPreferTranslation(!showTranslated);
        }}
      />
    ) : null,
  };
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
  const { entry, parsed } = findReadyPayload(state?.entries, itemId);
  const matching =
    parsed?.kind === "html_render" && parsed.originalAttachmentId === htmlRender.attachmentId
      ? parsed
      : undefined;
  const translatedAttachmentId = matching?.translatedAttachmentId || undefined;
  const showTranslated = preferTranslation ?? state?.enabled === true;
  const status = renderStatusOrToggle(
    Boolean(translatedAttachmentId),
    entry,
    showTranslated ? gt`Show original` : gt`Show translation`,
    isRetryingStatus(entry?.status) ? gt`Retrying translation…` : gt`Translating…`,
    () => setPreferTranslation(!showTranslated),
    true,
  );
  return {
    htmlRender:
      showTranslated && translatedAttachmentId
        ? {
            ...htmlRender,
            attachmentId: translatedAttachmentId,
            title: matching?.translatedTitle ?? htmlRender.title,
          }
        : htmlRender,
    action: status.action,
    isTranslating: status.isTranslating,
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
  const questionPayload = findReadyPayload(state?.entries, itemId).parsed;
  const answerPayload = findReadyPayload(state?.entries, answerMessageId).parsed;
  const questionData =
    questionPayload?.kind === "user_input_questions" && questionPayload.translated
      ? questionPayload
      : undefined;
  const answerData =
    answerPayload?.kind === "user_input_answers" && answerPayload.translated
      ? answerPayload
      : undefined;
  const showEnglishAnswer = preferTranslatedAnswer ?? false;
  const showTranslatedQuestion =
    preferTranslatedAnswer !== null ? !preferTranslatedAnswer : state?.enabled === true;

  let questionTextById = answer.questionTextById;
  if (showTranslatedQuestion && questionData && answer.questionTextById) {
    const next: Record<string, string> = { ...answer.questionTextById };
    for (const [qId, qText] of Object.entries(answer.questionTextById)) {
      const orig = questionData.original[qId];
      const tr = questionData.translated![qId];
      if (orig && tr && orig.question === qText) next[qId] = tr.question;
    }
    questionTextById = next;
  }

  let answers = answer.answers;
  if (!showEnglishAnswer && answerData) {
    const next: Record<string, unknown> = { ...answer.answers };
    for (const [qId, current] of Object.entries(answer.answers)) {
      next[qId] = restoreTranslatedAnswerValue(
        current,
        answerData.translated![qId],
        answerData.original[qId],
      );
    }
    answers = next;
  }

  return {
    answer: {
      ...answer,
      ...(questionTextById === undefined ? {} : { questionTextById }),
      answers,
    },
    action:
      questionData || answerData ? (
        <TranslationToggleButton
          label={showEnglishAnswer ? gt`Show original` : gt`Show translation`}
          onClick={() => setPreferTranslatedAnswer(!showEnglishAnswer)}
        />
      ) : null,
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

const EMPTY_PENDING_IDS: ReadonlySet<MessageId> = new Set();

export function getPendingTranslationMessageIds(
  entries: ReadonlyArray<{ readonly id: string; readonly delivery: string | null }> | undefined,
): ReadonlySet<MessageId> {
  if (!entries || entries.length === 0) return EMPTY_PENDING_IDS;
  const ids = new Set<MessageId>();
  for (const entry of entries) {
    if (isPendingDelivery(entry.delivery)) ids.add(MessageKey.make(entry.id));
  }
  return ids.size > 0 ? ids : EMPTY_PENDING_IDS;
}

export function usePendingTranslationMessageIds(
  target: ThreadTarget | null,
): ReadonlySet<MessageId> {
  const { state } = useThreadTranslation(target);
  return getPendingTranslationMessageIds(state?.entries);
}

export function useChatViewTranslationOptimistic<T extends { readonly id: MessageId }>(
  threadKey: string,
  optimisticMessages: ReadonlyArray<T>,
  isSendBusy: boolean,
  localDispatchStartedAt: string | null,
) {
  const pendingIds = usePendingTranslationMessageIds(parseScopedThreadKey(threadKey));
  const visibleOptimisticUserMessages =
    pendingIds.size === 0
      ? optimisticMessages
      : optimisticMessages.filter((message) => !pendingIds.has(message.id));
  const awaitingDispatch =
    isSendBusy && optimisticMessages.length > 0 && visibleOptimisticUserMessages.length === 0;
  return {
    visibleOptimisticUserMessages,
    isTimelineSendBusy: isSendBusy && !awaitingDispatch,
    timelineDispatchStartedAt: awaitingDispatch ? null : localDispatchStartedAt,
  };
}

export const threadProviderStyle = (
  driver: string | null | undefined,
  accentColor?: string | null,
): CSSProperties =>
  ({ "--thread-provider-color": providerTextColor(driver, accentColor) }) as CSSProperties;

export function PendingTranslationMessages({ target }: { target: ThreadTarget }) {
  const gt = useGT();
  const { state } = useThreadTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  const pending = state?.entries.filter((entry) => isPendingDelivery(entry.delivery));
  if (!pending || pending.length === 0) return null;
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane flex flex-col gap-3 py-2">
        {pending.map((entry) => {
          const retrying = isRetryingStatus(entry.status);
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
                  label={retrying ? gt`Retrying translation…` : gt`Translating…`}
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
