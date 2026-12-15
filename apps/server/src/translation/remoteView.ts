/**
 * Stateless translated view projector for remote/mobile clients that do not render local translation overlays.
 * Hooked from `ThreadTranslation.ts` (`remote`) and `wsCustom.ts` (`subscribeRemoteView`).
 * Swaps message, turn-item, and user-input strings using ready `ThreadTranslationEntry` snapshots without mutating storage.
 */
import * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

type Entries = ReadonlyMap<string, C.ThreadTranslationEntry>;
type Item = C.OrchestrationV2TurnItem;
type Msg = C.OrchestrationV2ConversationMessage;
type Page = C.OrchestrationV2ThreadHistoryPage;
type AnswerVal = C.TranslatedUserInputAnswerValue;

// User answers may have attachment notes or extra items appended after translation; restore matching prefixes only.
const restoreAnswer = (cur: unknown, tr?: AnswerVal, orig?: AnswerVal): unknown =>
  tr === undefined || orig === undefined
    ? cur
    : typeof cur === "string" && typeof tr === "string" && typeof orig === "string"
      ? cur === tr
        ? orig
        : tr && cur.startsWith(`${tr}\n\nAttached `)
          ? `${orig}${cur.slice(tr.length)}`
          : cur
      : Array.isArray(cur) &&
          Array.isArray(tr) &&
          Array.isArray(orig) &&
          cur.length >= tr.length &&
          tr.every((v, i) => cur[i] === v)
        ? [...orig, ...cur.slice(tr.length)]
        : cur;

function mapChanged<V>(rec: Readonly<Record<string, V>>, fn: (k: string, v: V) => V) {
  let out: Record<string, V> | undefined;
  for (const [k, v] of Object.entries(rec)) {
    const next = fn(k, v);
    if (next !== v) (out ??= { ...rec })[k] = next;
  }
  return out;
}

const readyPayload = (entries: Entries, id: string) => {
  const e = entries.get(id);
  return e?.status === "ready" ? C.parseThreadTranslationPayload(e.payload) : undefined;
};
// Swap direction flips by role (user: EN -> original ZH; assistant: EN -> translated ZH) and guards against stale text.
const swap = (entries: Entries, cur: string, id: string, user = false) => {
  const e = entries.get(id);
  if (!cur || e?.status !== "ready") return cur;
  const [src, rep] = user ? [e.text, e.original] : [e.original, e.text];
  return rep && src === cur && rep !== cur ? rep : cur;
};
const swapText = <T extends { text: string }>(
  entries: Entries,
  r: T,
  id: string,
  user: boolean,
) => {
  const next = swap(entries, r.text, id, user);
  return next === r.text ? r : { ...r, text: next };
};

function mapUserInput(entries: Entries, i: Extract<Item, { type: "user_input_request" }>) {
  let changed = false;
  let { questions, questionAnswer: qa } = i;
  const qp = readyPayload(entries, i.id);
  if (qp?.kind === "user_input_questions" && qp.translated) {
    const trMap = qp.translated;
    questions = i.questions.map((q) => {
      const [orig, tr] = [qp.original[q.id], trMap[q.id]];
      if (!orig || !tr || orig.question !== q.question) return q;
      changed = true;
      return {
        ...q,
        header: tr.header,
        question: tr.question,
        options: q.options.map((o, idx) => {
          const [to, oo] = [tr.options[idx], orig.options[idx]];
          // Preserve raw English `value` before replacing `label` so option selection submits the original choice.
          return !to || !oo || oo.label !== o.label
            ? o
            : { ...o, value: o.value ?? o.label, label: to.label, description: to.description };
        }),
      };
    });
    const nextText =
      qa?.questionTextById &&
      mapChanged(qa.questionTextById, (k, v) =>
        qp.original[k]?.question === v && trMap[k] ? trMap[k].question : v,
      );
    if (nextText) {
      changed = true;
      qa = { ...qa!, questionTextById: nextText };
    }
  }
  const ap = qa && readyPayload(entries, C.runtimeRequestAnswerTranslationId(i.requestId));
  if (qa && ap?.kind === "user_input_answers" && ap.translated) {
    const nextAns = mapChanged(qa.answers, (k, v) =>
      restoreAnswer(v, ap.translated![k], ap.original[k]),
    );
    if (nextAns) {
      changed = true;
      qa = { ...qa, answers: nextAns };
    }
  }
  return changed ? { ...i, questions, ...(qa ? { questionAnswer: qa } : {}) } : i;
}

const isViewItem = (i: Item) =>
  i.type === "user_message" ||
  i.type === "user_input_request" ||
  ((i.type === "assistant_message" || i.type === "proposed_plan") && !i.streaming);

export function remoteView(
  read: (
    t: C.ThreadId,
    msgs: readonly Msg[],
    items: readonly Item[],
    op: boolean,
  ) => Effect.Effect<readonly C.ThreadTranslationEntry[]>,
) {
  const present = Effect.fnUntraced(function* (
    t: C.ThreadId,
    msgs: readonly Msg[],
    items: readonly Item[],
    op: boolean,
  ) {
    const entries: Entries = new Map((yield* read(t, msgs, items, op)).map((e) => [e.id, e]));
    const seen = new Map<string, Item>();
    const item = (i: Item) => {
      if (i.threadId !== t) return i;
      const hit = seen.get(i.id);
      if (hit) return hit;
      const res: Item =
        i.type === "proposed_plan" && !i.streaming
          ? ((n) => (n === i.markdown ? i : { ...i, markdown: n }))(swap(entries, i.markdown, i.id))
          : i.type === "user_input_request"
            ? mapUserInput(entries, i)
            : i.type === "user_message" || i.type === "assistant_message"
              ? swapText(entries, i, i.messageId, i.type === "user_message")
              : i;
      seen.set(i.id, res);
      return res;
    };
    const row = (r: Page["items"][number]) => {
      const next = item(r.item);
      return next === r.item ? r : { ...r, item: next };
    };
    return {
      message: (m: Msg) => swapText(entries, m, m.id, m.role === "user"),
      item,
      row,
      empty: !entries.size,
    };
  });

  const projection = Effect.fnUntraced(function* (
    p: C.OrchestrationV2ThreadProjection,
    op: boolean,
  ) {
    const v = yield* present(p.thread.id, p.messages, p.turnItems, op);
    return v.empty
      ? p
      : {
          ...p,
          messages: p.messages.map(v.message),
          turnItems: p.turnItems.map(v.item),
          visibleTurnItems: p.visibleTurnItems.map(v.row),
        };
  });
  const history = Effect.fnUntraced(function* (t: C.ThreadId, page: Page, op: boolean) {
    const v = yield* present(
      t,
      [],
      page.items.map((r) => r.item),
      op,
    );
    return v.empty ? page : { ...page, items: page.items.map(v.row) };
  });
  const frame = Effect.fnUntraced(function* (
    t: C.ThreadId,
    f: C.OrchestrationV2ThreadStreamItem,
    op: boolean,
  ) {
    if (f.kind === "snapshot") return { ...f, projection: yield* projection(f.projection, op) };
    if (f.kind !== "event") return f;
    const e = f.event;
    if (e.type === "message.updated" && !e.payload.streaming)
      return {
        ...f,
        event: { ...e, payload: (yield* present(t, [e.payload], [], op)).message(e.payload) },
      };
    if (e.type === "turn-item.updated" && isViewItem(e.payload))
      return {
        ...f,
        event: { ...e, payload: (yield* present(t, [], [e.payload], op)).item(e.payload) },
      };
    return f;
  });
  return { projection, history, frame };
}

// Restart snapshot-then-live on every translation update so already-emitted items re-project with ready text.
export const subscribeRemoteView = <E, R>(
  updates: Stream.Stream<unknown>,
  snapshotThenLive: Stream.Stream<C.OrchestrationV2ThreadStreamItem, E, R>,
) => updates.pipe(Stream.switchMap(() => snapshotThenLive));
