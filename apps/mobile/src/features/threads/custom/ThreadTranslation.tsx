/**
 * Mobile hooks and React Native views for Claude thread auto-translation (messages, reasoning/plan
 * items, user-input Q&A, settings switch, and pending-send queue). Hooked into `ThreadFeed.tsx`,
 * `ThreadDetailScreen.tsx`, `ThreadSettingsSheet.tsx`, `PendingUserInputCard.tsx`, and `thread-work-log.tsx`.
 */
import { useAtomValue } from "@effect/atom-react";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import * as UI from "@t3tools/client-runtime/work-log/user-input";
import * as C from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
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

type Target = { readonly environmentId: C.EnvironmentId; readonly threadId: C.ThreadId };
type ItemRef = {
  readonly threadId: C.ThreadId;
  readonly id: C.TurnItemId;
  readonly streaming?: boolean;
};
export type TranslatedRenderer = (text: string, isTr: boolean, action: ReactNode) => ReactNode;

const FALSE_ATOM = Atom.make(false);
const ICON = { ios: "translate", android: "translate" } as const;
const mapObj = <V,>(obj: Record<string, V>, fn: (k: string, v: V) => V) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fn(k, v)]));

// Always calls `useAtomValue` with `FALSE_ATOM` when `target` is null to preserve hook order;
// per-entry subscriptions only activate for Claude threads with translation configured.
function useTranslation(
  target: Target | null,
  messageIds: C.MessageId[] = [],
  itemIds: C.TurnItemId[] = [],
  enabled = true,
) {
  const configs = useServerConfigs();
  const shell = useThreadShell(target);
  const s = target ? configs.get(target.environmentId)?.settings : undefined;
  const claude =
    shell &&
    s &&
    C.isClaudeTranslationInstance(s.providerInstances, shell.modelSelection.instanceId);
  const { translation, controlTranslation } = orchestrationEnvironment.v2;
  const data = useEnvironmentQuery(
    target && enabled && (!(messageIds.length || itemIds.length) || (claude && s.translation))
      ? translation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, messageIds, itemIds },
        })
      : null,
  ).data;
  const canOperate = useAtomValue(
    target ? controlTranslation.permissionAtom(target.environmentId) : FALSE_ATOM,
  );
  const run = useAtomCommand(controlTranslation);
  const dispatch = (action: Parameters<typeof run>[0]["input"]["action"]) => {
    if (target)
      void run({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, action },
      });
  };
  return [data, canOperate, dispatch] as const;
}

const TextBtn = (p: { label: string; onPress: () => void }) => (
  <Button size="compact" tone="text" label={p.label} onPress={p.onPress} />
);

function Toggle(p: { showOrig: boolean; onPress: () => void; pill?: boolean }) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={p.showOrig ? gt`Show original` : gt`Show translation`}
      hitSlop={8}
      className={`${p.pill ? "size-8 rounded-full bg-subtle-strong" : "size-7"} items-center justify-center active:opacity-60`}
      onPress={p.onPress}
    >
      <SymbolView name={ICON} size={15} tintColorClassName="accent-icon-subtle" />
    </Pressable>
  );
}

const ready = (state: ReturnType<typeof useTranslation>[0], id?: string) => {
  const e = id ? state?.entries.find((c) => c.id === id) : undefined;
  const p = e?.status === "ready" ? C.parseThreadTranslationPayload(e.payload) : undefined;
  return p && "translated" in p && p.translated ? p : undefined;
};

// Reverts translated string answers (including `"\n\nAttached ..."` suffixes) or option prefixes
// back to the user's original input when displaying historical Q&A entries.
function restoreAnswer(cur: unknown, tr: unknown, orig: unknown): unknown {
  if (typeof cur === "string" && typeof tr === "string" && typeof orig === "string") {
    return cur === tr
      ? orig
      : tr && cur.startsWith(`${tr}\n\nAttached `)
        ? `${orig}${cur.slice(tr.length)}`
        : cur;
  }
  const arr = Array.isArray(cur) && Array.isArray(tr) && Array.isArray(orig);
  return arr && cur.length >= tr.length && tr.every((v, i) => cur[i] === v)
    ? [...orig, ...cur.slice(tr.length)]
    : cur;
}

function TranslatedText(p: {
  target: Target | null;
  messageId?: C.MessageId;
  itemId?: C.TurnItemId;
  original: string;
  streaming?: boolean;
  sent?: boolean;
  render?: (text: string) => ReactNode;
  children?: TranslatedRenderer;
}) {
  const gt = useGT();
  const { target, messageId, itemId, original, streaming, sent, render, children } = p;
  const id = messageId ?? itemId;
  const [override, setOverride] = useState<{ id: string; show: boolean } | null>(null);
  const [state, canOperate, dispatch] = useTranslation(
    target,
    messageId ? [messageId] : [],
    itemId ? [itemId] : [],
    !streaming && id !== undefined,
  );
  const entry = state?.entries.find(
    (c) => c.id === id && (!sent || c.text === original || c.original === original),
  );
  const show =
    (id && override?.id === id ? override.show : null) ?? (!sent && state?.enabled === true);
  const text = show ? (entry?.text ?? original) : (entry?.original ?? original);
  const action =
    entry?.text && id ? (
      <Toggle showOrig={show} onPress={() => setOverride({ id, show: !show })} />
    ) : entry?.status === "failed" && canOperate && !sent && target ? (
      <TextBtn
        label={gt`Retry translation`}
        onPress={() => dispatch({ type: "retry", id: entry.id })}
      />
    ) : null;
  return render ? (
    <>
      {render(text)}
      {action}
    </>
  ) : (
    children!(text, Boolean(show && entry?.text), action)
  );
}

export const renderTranslatedMessage = (
  target: Target,
  message: { readonly id: C.MessageId; readonly streaming?: boolean },
  original: string,
  children: TranslatedRenderer,
  disabled?: boolean,
  sent?: boolean,
) => (
  <TranslatedText
    key={message.id}
    {...{ target, original, sent }}
    messageId={message.id}
    streaming={Boolean(message.streaming) || !original.trim() || Boolean(disabled)}
  >
    {children}
  </TranslatedText>
);

export function renderTranslatedTurnItem(
  environmentId: C.EnvironmentId,
  item: (ItemRef & { readonly type?: string }) | null | undefined,
  original: string,
  render: (text: string) => ReactNode,
) {
  const v =
    item && (!item.type || item.type === "reasoning" || item.type === "proposed_plan")
      ? item
      : null;
  return (
    <TranslatedText
      target={v ? { environmentId, threadId: v.threadId } : null}
      itemId={v?.id}
      original={original}
      streaming={!original || v?.streaming}
      render={render}
    />
  );
}

export function useTranslatedUserInputQuestions(p: {
  environmentId: C.EnvironmentId;
  threadId: C.ThreadId;
  pendingUserInput: { itemId?: C.TurnItemId; questions: ReadonlyArray<ThreadUserInputQuestion> };
}) {
  const { itemId, questions } = p.pendingUserInput;
  const [prefer, setPrefer] = useState<boolean | null>(null);
  const [state] = useTranslation(p, [], itemId ? [itemId] : [], itemId !== undefined);
  const rq = ready(state, itemId);
  const q = rq?.kind === "user_input_questions" ? rq : null;
  const show = prefer ?? state?.enabled === true;
  const action = q ? <Toggle pill showOrig={show} onPress={() => setPrefer(!show)} /> : null;
  if (!show || !q) return { questions, action };
  return {
    action,
    questions: questions.map((item) => {
      const [o, t] = [q.original[item.id], q.translated![item.id]];
      if (!o || !t || o.question !== item.question) return item;
      const options = item.options.map((opt, i) => {
        const [oo, ot] = [o.options[i], t.options[i]];
        return !oo || !ot || oo.label !== opt.label
          ? opt
          : { ...opt, value: opt.value ?? opt.label.trim(), ...ot };
      });
      return { ...item, header: t.header, question: t.question, options };
    }),
  };
}

export function TranslatedQuestionAnswerHistory(p: {
  environmentId: C.EnvironmentId;
  item: ItemRef;
  answer: C.UserInputAttachmentAnswerPayload;
  questions?: ReturnType<typeof UI.userInputRequestQuestions>;
}) {
  const { environmentId, item, answer, questions } = p;
  const messages = useMessages();
  const [preferEn, setPreferEn] = useState<boolean | null>(null);
  const answerId = C.runtimeRequestAnswerTranslationId(answer.requestId);
  const [state] = useTranslation({ environmentId, threadId: item.threadId }, [answerId], [item.id]);
  const rq = ready(state, item.id);
  const ra = ready(state, answerId);
  const q = rq?.kind === "user_input_questions" ? rq : null;
  const a = ra?.kind === "user_input_answers" ? ra : null;
  const showEn = preferEn ?? false;
  const showTrQ = preferEn !== null ? !preferEn : state?.enabled === true;
  const questionTextById =
    showTrQ && q && answer.questionTextById
      ? mapObj(answer.questionTextById, (k, v) =>
          q.original[k]?.question === v && q.translated![k] ? q.translated![k].question : v,
        )
      : answer.questionTextById;
  const answers =
    !showEn && a
      ? mapObj(answer.answers, (k, v) => restoreAnswer(v, a.translated![k], a.original[k]))
      : answer.answers;
  const { entries } = UI.getQuestionAnswerHistory(
    { ...answer, questionTextById, answers },
    questions,
    messages,
  );
  return (
    <>
      <QuestionAnswerHistory environmentId={environmentId} entries={entries} />
      {q || a ? (
        <View className="ms-8 pt-2">
          <Toggle showOrig={showEn} onPress={() => setPreferEn(!showEn)} />
        </View>
      ) : null}
    </>
  );
}

export function ThreadTranslationSettingRow(p: {
  environmentId: C.EnvironmentId | null;
  threadId?: C.ThreadId;
}) {
  const gt = useGT();
  const target =
    p.environmentId && p.threadId ? { environmentId: p.environmentId, threadId: p.threadId } : null;
  const [state, canOperate, dispatch] = useTranslation(target);
  if (!target || !canOperate || !state?.available) return null;
  const label = gt`Auto-translate conversation`;
  return (
    <View className="ml-4 min-h-[48px] flex-row items-center justify-between gap-2 border-b border-border-subtle py-2 pr-3.5">
      <Text className="shrink text-base text-foreground" numberOfLines={1}>
        {label}
      </Text>
      <ThemedSwitch
        accessibilityHint={state.enabled ? gt`Turn translation off` : gt`Turn translation on`}
        accessibilityLabel={label}
        onValueChange={() => dispatch({ type: "setEnabled", enabled: !state.enabled })}
        value={state.enabled}
      />
    </View>
  );
}

export function ThreadTranslationControls(target: Target) {
  const gt = useGT();
  const [state, canOperate, dispatch] = useTranslation(target);
  const pending = state?.entries.filter(
    (e) => e.delivery === "pending" || e.delivery === "dispatching",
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
            <TextBtn
              label={gt`Cancel send`}
              onPress={() => dispatch({ type: "cancel", messageId: C.MessageId.make(entry.id) })}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}
