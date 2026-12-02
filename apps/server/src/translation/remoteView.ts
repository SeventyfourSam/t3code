import {
  parseThreadTranslationPayload,
  runtimeRequestAnswerTranslationId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ThreadId,
  type ThreadTranslationEntry,
  type TranslatedUserInputAnswerValue,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

type Message = OrchestrationV2ConversationMessage;
type Item = OrchestrationV2TurnItem;
type Row = OrchestrationV2ThreadHistoryPage["items"][number];

function restoreUserInputAnswer(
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

export function remoteView(
  read: (
    thread: ThreadId,
    messages: readonly Message[],
    items: readonly Item[],
    canOperate: boolean,
  ) => Effect.Effect<readonly ThreadTranslationEntry[]>,
) {
  const present = Effect.fnUntraced(function* (
    thread: ThreadId,
    messages: readonly Message[],
    items: readonly Item[],
    canOperate: boolean,
  ) {
    const entries = new Map(
      (yield* read(thread, messages, items, canOperate)).map((entry) => [entry.id, entry]),
    );
    const text = <T extends { text: string }>(record: T, id: string, user: boolean): T => {
      if (!record.text) return record;
      const entry = entries.get(id);
      if (!entry || entry.status !== "ready") return record;
      const replacement = user ? entry.original : entry.text;
      const source = user ? entry.text : entry.original;
      return replacement && source === record.text && replacement !== record.text
        ? { ...record, text: replacement }
        : record;
    };
    const proposedPlan = (i: Extract<Item, { type: "proposed_plan" }>) => {
      if (i.streaming || !i.markdown) return i;
      const entry = entries.get(i.id);
      if (!entry || entry.status !== "ready") return i;
      return entry.text && entry.original === i.markdown && entry.text !== i.markdown
        ? { ...i, markdown: entry.text }
        : i;
    };
    const userInput = (i: Extract<Item, { type: "user_input_request" }>) => {
      let changed = false;
      let questions = i.questions;
      let questionAnswer = i.questionAnswer;
      const questionEntry = entries.get(i.id);
      const questionPayload =
        questionEntry?.status === "ready"
          ? parseThreadTranslationPayload(questionEntry.payload)
          : undefined;
      if (questionPayload?.kind === "user_input_questions" && questionPayload.translated) {
        const translatedQuestions = questionPayload.translated;
        questions = i.questions.map((question) => {
          const orig = questionPayload.original[question.id];
          const tr = translatedQuestions[question.id];
          if (!orig || !tr || orig.question !== question.question) return question;
          changed = true;
          return {
            ...question,
            header: tr.header,
            question: tr.question,
            options: question.options.map((option, index) => {
              const trOpt = tr.options[index];
              const origOpt = orig.options[index];
              if (!trOpt || !origOpt || origOpt.label !== option.label) return option;
              return {
                ...option,
                value: option.value ?? option.label,
                label: trOpt.label,
                description: trOpt.description,
              };
            }),
          };
        });
        if (questionAnswer?.questionTextById) {
          const nextQuestionTextById: Record<string, string> = {
            ...questionAnswer.questionTextById,
          };
          let textChanged = false;
          for (const [qId, qText] of Object.entries(questionAnswer.questionTextById)) {
            const orig = questionPayload.original[qId];
            const tr = translatedQuestions[qId];
            if (orig && tr && orig.question === qText && tr.question !== qText) {
              nextQuestionTextById[qId] = tr.question;
              textChanged = true;
            }
          }
          if (textChanged) {
            changed = true;
            questionAnswer = { ...questionAnswer, questionTextById: nextQuestionTextById };
          }
        }
      }
      if (questionAnswer) {
        const answerEntry = entries.get(runtimeRequestAnswerTranslationId(i.requestId));
        const answerPayload =
          answerEntry?.status === "ready"
            ? parseThreadTranslationPayload(answerEntry.payload)
            : undefined;
        if (answerPayload?.kind === "user_input_answers" && answerPayload.translated) {
          const nextAnswers: Record<string, unknown> = { ...questionAnswer.answers };
          let answerChanged = false;
          for (const [qId, current] of Object.entries(questionAnswer.answers)) {
            const restored = restoreUserInputAnswer(
              current,
              answerPayload.translated[qId],
              answerPayload.original[qId],
            );
            if (restored !== current) {
              nextAnswers[qId] = restored;
              answerChanged = true;
            }
          }
          if (answerChanged) {
            changed = true;
            questionAnswer = { ...questionAnswer, answers: nextAnswers };
          }
        }
      }
      return changed ? { ...i, questions, ...(questionAnswer ? { questionAnswer } : {}) } : i;
    };
    const message = (m: Message) => text(m, m.id, m.role === "user");
    const presented = new Map<string, Item>();
    const item = (i: Item) => {
      if (i.threadId !== thread) return i;
      const existing = presented.get(i.id);
      if (existing) return existing;
      const result =
        i.type === "reasoning"
          ? text(i, i.id, false)
          : i.type === "proposed_plan"
            ? proposedPlan(i)
            : i.type === "user_input_request"
              ? userInput(i)
              : i.type === "user_message" || i.type === "assistant_message"
                ? text(i, i.messageId, i.type === "user_message")
                : i;
      presented.set(i.id, result);
      return result;
    };
    const row = (r: Row) => {
      const rendered = item(r.item);
      return rendered === r.item ? r : { ...r, item: rendered };
    };
    return { message, item, row, empty: entries.size === 0 };
  });

  const projection = Effect.fnUntraced(function* (
    p: OrchestrationV2ThreadProjection,
    canOperate: boolean,
  ) {
    const view = yield* present(p.thread.id, p.messages, p.turnItems, canOperate);
    return view.empty
      ? p
      : {
          ...p,
          messages: p.messages.map(view.message),
          turnItems: p.turnItems.map(view.item),
          visibleTurnItems: p.visibleTurnItems.map(view.row),
        };
  });
  const history = Effect.fnUntraced(function* (
    thread: ThreadId,
    page: OrchestrationV2ThreadHistoryPage,
    canOperate: boolean,
  ) {
    const view = yield* present(
      thread,
      [],
      page.items.map((r) => r.item),
      canOperate,
    );
    return view.empty ? page : { ...page, items: page.items.map(view.row) };
  });
  const frame = Effect.fnUntraced(function* (
    thread: ThreadId,
    f: OrchestrationV2ThreadStreamItem,
    canOperate: boolean,
  ) {
    if (f.kind === "snapshot")
      return { ...f, projection: yield* projection(f.projection, canOperate) };
    if (f.kind !== "event") return f;
    const e = f.event;
    if (e.type === "message.updated" && !e.payload.streaming) {
      const v = yield* present(thread, [e.payload], [], canOperate);
      return { ...f, event: { ...e, payload: v.message(e.payload) } };
    }
    if (
      e.type === "turn-item.updated" &&
      (e.payload.type === "user_message" ||
        e.payload.type === "user_input_request" ||
        ((e.payload.type === "reasoning" ||
          e.payload.type === "assistant_message" ||
          e.payload.type === "proposed_plan") &&
          !e.payload.streaming))
    ) {
      const v = yield* present(thread, [], [e.payload], canOperate);
      return { ...f, event: { ...e, payload: v.item(e.payload) } };
    }
    return f;
  });
  return { projection, history, frame };
}

export function subscribeRemoteView<E, R>(
  updates: Stream.Stream<unknown>,
  snapshotThenLive: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
) {
  return updates.pipe(Stream.switchMap(() => snapshotThenLive));
}
