import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  ThreadId,
  ThreadTranslationEntry,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

type Message = OrchestrationV2ConversationMessage;
type Item = OrchestrationV2TurnItem;
type Row = OrchestrationV2ThreadHistoryPage["items"][number];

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
    const message = (m: Message) => text(m, m.id, m.role === "user");
    const presented = new Map<string, Item>();
    const item = (i: Item) => {
      if (i.threadId !== thread) return i;
      const existing = presented.get(i.id);
      if (existing) return existing;
      const result =
        i.type === "reasoning"
          ? text(i, i.id, false)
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
        ((e.payload.type === "reasoning" || e.payload.type === "assistant_message") &&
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
