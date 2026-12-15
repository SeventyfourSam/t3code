/**
 * Web hooks and UI controls for Claude thread auto-translation (messages, turn items, user-input
 * Q&A, HTML renders, pending outbound queue) plus thread provider accent styling. Hooked into
 * `ChatView.tsx`, `ChatHeader.tsx`, `MessagesTimeline.tsx`, `Timeline*Row.tsx`, and `HtmlRenderFrame.tsx`.
 */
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

const isActive = (s?: string) =>
  s === "queued" || s === "working" || s === "retrying" || s === "failed";
const isRetrying = (s?: string) => s === "retrying" || s === "failed";
const isPendingDelivery = (d: string | null) => d === "pending" || d === "dispatching";
const EMPTY_PENDING_IDS: ReadonlySet<MessageId> = new Set();

// Opens a thread-level observe stream unconditionally (for toggle/pending state) but gates per-row
// ID subscriptions on Claude instances with translation configured to avoid idle RPC fan-out.
function useThreadTranslation(
  target: ThreadTarget | null,
  messageIds: readonly MessageId[] = [],
  itemIds: readonly TurnItemId[] = [],
) {
  const configs = useServerConfigs();
  const shell = useThreadShell(target);
  const settings = target ? configs.get(target.environmentId)?.settings : undefined;
  const claude = Boolean(
    shell &&
    settings &&
    isClaudeTranslationInstance(settings.providerInstances, shell.modelSelection.instanceId),
  );
  const hasIds = messageIds.length > 0 || itemIds.length > 0;
  const data = useEnvironmentQuery(
    target && (!hasIds || (claude && settings?.translation))
      ? orchestrationEnvironment.v2.translation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, messageIds: [...messageIds], itemIds: [...itemIds] },
        })
      : null,
  ).data;
  // Upstream tests mock useEnvironmentQuery with one payload for every query.
  return { state: data?.entries ? data : undefined, isClaude: claude };
}

function useTranslationControl(target: ThreadTarget) {
  const { state } = useThreadTranslation(target);
  const control = orchestrationEnvironment.v2.controlTranslation;
  const canOperate = useAtomValue(control.permissionAtom(target.environmentId));
  const run = useAtomCommand(control);
  return { state, canOperate, run };
}

// Matches exact translated strings, `"<translated>\n\nAttached ..."` suffixes, or translated option
// prefixes so user-visible Q&A history displays the user's original phrasing instead of sent English.
function restoreTranslatedAnswerValue(
  cur: unknown,
  tr: TranslatedUserInputAnswerValue | undefined,
  orig: TranslatedUserInputAnswerValue | undefined,
): unknown {
  if (tr === undefined || orig === undefined) return cur;
  if (typeof cur === "string" && typeof tr === "string" && typeof orig === "string") {
    if (cur === tr) return orig;
    return tr.length > 0 && cur.startsWith(`${tr}\n\nAttached `)
      ? `${orig}${cur.slice(tr.length)}`
      : cur;
  }
  if (
    Array.isArray(cur) &&
    Array.isArray(tr) &&
    Array.isArray(orig) &&
    cur.length >= tr.length &&
    tr.every((v, i) => cur[i] === v)
  ) {
    return [...orig, ...cur.slice(tr.length)];
  }
  return cur;
}

const OrbitBadge = ({ retrying, label }: { retrying: boolean; label: string }) => (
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

function useTranslationAction(
  ready: boolean,
  entry: ThreadTranslationEntry | undefined,
  showingOrigToggle: boolean,
  onToggle: () => void,
  opts: { glass?: boolean; orbit?: boolean; stop?: boolean } = {},
) {
  const gt = useGT();
  const isTranslating = Boolean(!ready && opts.orbit !== false && isActive(entry?.status));
  const label = showingOrigToggle ? gt`Show original` : gt`Show translation`;
  const action = ready ? (
    <SharedTooltipTrigger
      label={label}
      {...(opts.glass ? { side: "left" as const } : {})}
      render={
        <Button
          type="button"
          size={opts.glass ? "icon-xs" : "xs"}
          variant={opts.glass ? "glass" : "ghost-muted"}
          aria-label={label}
          onClick={(e) => {
            if (opts.stop) {
              e.preventDefault();
              e.stopPropagation();
            }
            onToggle();
          }}
        />
      }
    >
      <LanguagesIcon className={opts.glass ? "size-3.5" : "size-3"} />
    </SharedTooltipTrigger>
  ) : isTranslating ? (
    <OrbitBadge
      retrying={isRetrying(entry?.status)}
      label={isRetrying(entry?.status) ? gt`Retrying translation…` : gt`Translating…`}
    />
  ) : null;
  return { isTranslating, action };
}

const findPayload = (entries: readonly ThreadTranslationEntry[] | undefined, id?: string) => {
  const entry = id ? entries?.find((c) => c.id === id) : undefined;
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
  const [prefer, setPrefer] = useState<boolean | null>(null);
  const messageId = "messageId" in source ? source.messageId : undefined;
  const itemId = "itemId" in source ? source.itemId : undefined;
  const { state, isClaude } = useThreadTranslation(
    target,
    messageId ? [messageId] : [],
    itemId ? [itemId] : [],
  );
  const entry = state?.entries.find((c) => c.id === (messageId ?? itemId));
  const cur = !sent || entry?.text === original || entry?.original === original ? entry : undefined;
  const translated = cur?.text;
  const show = prefer ?? (!sent && state?.enabled === true);
  const status = useTranslationAction(Boolean(translated), entry, show, () => setPrefer(!show));
  return {
    text: bypass ? original : show ? (translated ?? original) : (cur?.original ?? original),
    action: bypass ? null : status.action,
    isClaude,
    showingTranslation: !bypass && Boolean(show && translated),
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
  questions: readonly ThreadUserInputQuestion[],
) {
  const [prefer, setPrefer] = useState<boolean | null>(null);
  const { state } = useThreadTranslation(
    target && itemId ? target : null,
    [],
    itemId ? [itemId] : [],
  );
  const { parsed } = findPayload(state?.entries, itemId);
  const trRec = parsed?.kind === "user_input_questions" ? parsed.translated : undefined;
  const origRec = parsed?.kind === "user_input_questions" ? parsed.original : undefined;
  const show = prefer ?? state?.enabled === true;
  const { action } = useTranslationAction(Boolean(trRec), undefined, show, () => setPrefer(!show), {
    orbit: false,
    stop: true,
  });
  return {
    questions:
      show && trRec && origRec
        ? questions.map((q) => {
            const orig = origRec[q.id],
              tr = trRec[q.id];
            if (!orig || !tr || orig.question !== q.question) return q;
            return {
              ...q,
              header: tr.header,
              question: tr.question,
              options: q.options.map((opt, i) => {
                const o = orig.options[i],
                  t = tr.options[i];
                return !o || !t || o.label !== opt.label
                  ? opt
                  : {
                      ...opt,
                      value: opt.value ?? opt.label,
                      label: t.label,
                      description: t.description,
                    };
              }),
            };
          })
        : questions,
    action,
  };
}

export function useTranslatedHtmlRender(
  target: ThreadTarget | null,
  itemId: TurnItemId | undefined,
  htmlRender: HtmlRenderReference,
) {
  const [prefer, setPrefer] = useState<boolean | null>(null);
  const { state } = useThreadTranslation(
    target && itemId ? target : null,
    [],
    itemId ? [itemId] : [],
  );
  const { entry, parsed } = findPayload(state?.entries, itemId);
  const matching =
    parsed?.kind === "html_render" && parsed.originalAttachmentId === htmlRender.attachmentId
      ? parsed
      : undefined;
  const trId = matching?.translatedAttachmentId || undefined;
  const show = prefer ?? state?.enabled === true;
  const status = useTranslationAction(Boolean(trId), entry, show, () => setPrefer(!show), {
    glass: true,
  });
  return {
    htmlRender:
      show && trId
        ? {
            ...htmlRender,
            attachmentId: trId,
            title: matching?.translatedTitle ?? htmlRender.title,
          }
        : htmlRender,
    action: status.action,
    isTranslating: status.isTranslating,
    showingTranslation: Boolean(show && trId),
  };
}

export function useTranslatedQuestionAnswer(
  target: ThreadTarget | null,
  itemId: TurnItemId | undefined,
  answer: UserInputAttachmentAnswerPayload,
) {
  const [preferEn, setPreferEn] = useState<boolean | null>(null);
  const ansId = runtimeRequestAnswerTranslationId(answer.requestId);
  const { state } = useThreadTranslation(target, [ansId], itemId ? [itemId] : []);
  const qParsed = findPayload(state?.entries, itemId).parsed;
  const aParsed = findPayload(state?.entries, ansId).parsed;
  const qData =
    qParsed?.kind === "user_input_questions" && qParsed.translated ? qParsed : undefined;
  const aData = aParsed?.kind === "user_input_answers" && aParsed.translated ? aParsed : undefined;
  const showEn = preferEn ?? false;
  const showTrQ = preferEn !== null ? !preferEn : state?.enabled === true;
  const { action } = useTranslationAction(
    Boolean(qData || aData),
    undefined,
    showEn,
    () => setPreferEn(!showEn),
    {
      orbit: false,
    },
  );

  const questionTextById =
    showTrQ && qData && answer.questionTextById
      ? Object.fromEntries(
          Object.entries(answer.questionTextById).map(([id, text]) => {
            const orig = qData.original[id],
              tr = qData.translated![id];
            return [id, orig && tr && orig.question === text ? tr.question : text];
          }),
        )
      : answer.questionTextById;
  const answers =
    !showEn && aData
      ? Object.fromEntries(
          Object.entries(answer.answers).map(([id, cur]) => [
            id,
            restoreTranslatedAnswerValue(cur, aData.translated![id], aData.original[id]),
          ]),
        )
      : answer.answers;

  return {
    answer: { ...answer, ...(questionTextById === undefined ? {} : { questionTextById }), answers },
    action,
  };
}

export function useThreadTranslationToggle(target: ThreadTarget) {
  const { state, canOperate, run } = useTranslationControl(target);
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

export function getPendingTranslationMessageIds(
  entries: readonly { readonly id: string; readonly delivery: string | null }[] | undefined,
): ReadonlySet<MessageId> {
  if (!entries?.length) return EMPTY_PENDING_IDS;
  const ids = new Set<MessageId>();
  for (const e of entries) if (isPendingDelivery(e.delivery)) ids.add(MessageKey.make(e.id));
  return ids.size > 0 ? ids : EMPTY_PENDING_IDS;
}

export function usePendingTranslationMessageIds(
  target: ThreadTarget | null,
): ReadonlySet<MessageId> {
  return getPendingTranslationMessageIds(useThreadTranslation(target).state?.entries);
}

// Hides upstream optimistic bubbles while a prompt awaits pre-send translation so
// `PendingTranslationMessages` renders a single cancelable bubble instead of duplicates.
export function useChatViewTranslationOptimistic<T extends { readonly id: MessageId }>(
  threadKey: string,
  optimisticMessages: readonly T[],
  isSendBusy: boolean,
  localDispatchStartedAt: string | null,
) {
  const pendingIds = usePendingTranslationMessageIds(parseScopedThreadKey(threadKey));
  const visibleOptimisticUserMessages = pendingIds.size
    ? optimisticMessages.filter((m) => !pendingIds.has(m.id))
    : optimisticMessages;
  const awaitingDispatch =
    isSendBusy && optimisticMessages.length > 0 && visibleOptimisticUserMessages.length === 0;
  return {
    visibleOptimisticUserMessages,
    isTimelineSendBusy: isSendBusy && !awaitingDispatch,
    timelineDispatchStartedAt: awaitingDispatch ? null : localDispatchStartedAt,
  };
}

export const threadProviderStyle = (
  status: {
    readonly driver?: string | null | undefined;
    readonly accentColor?: string | null | undefined;
  } | null,
  fallbackDriver?: string | null,
): CSSProperties =>
  ({
    "--thread-provider-color": providerTextColor(
      status?.driver ?? fallbackDriver,
      status?.accentColor,
    ),
  }) as CSSProperties;

export function PendingTranslationMessages({ target }: { target: ThreadTarget }) {
  const gt = useGT();
  const { state, canOperate, run } = useTranslationControl(target);
  const pending = state?.entries.filter((e) => isPendingDelivery(e.delivery));
  if (!pending?.length) return null;
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane flex flex-col gap-3 py-2">
        {pending.map((entry) => {
          const retrying = isRetrying(entry.status);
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
                <OrbitBadge
                  retrying={retrying}
                  label={retrying ? gt`Retrying translation…` : gt`Translating…`}
                />
                {canOperate && entry.delivery === "pending" && (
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
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
