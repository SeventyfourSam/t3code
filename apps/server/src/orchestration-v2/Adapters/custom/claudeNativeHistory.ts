/**
 * Custom Claude native-history and telemetry helpers imported by `Adapters/ClaudeAdapter.ts`.
 * Provides profile-mismatch guards, streaming output-token rate tracking, worker-backed transcript
 * snapshot/deletion methods, and rewind-cursor resolution for thread-start and checkpoint rollbacks.
 */
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type * as C from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as PA from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { readClaudeTranscriptTimes } from "../../../provider/ClaudeSessionHistory.ts";

type PT = C.OrchestrationV2ProviderThread;
type Turn = C.OrchestrationV2ProviderTurn;
type HistMsg = {
  readonly type: string;
  readonly uuid: string;
  readonly message: { readonly content: unknown; readonly model?: unknown };
};

const protoErr = (driver: C.ProviderDriverKind, detail: string, cause?: unknown) =>
  new PA.ProviderAdapterProtocolError({
    driver,
    detail,
    ...(cause !== undefined ? { cause } : {}),
  });

export const assertClaudeHistoryProfile = (
  driver: C.ProviderDriverKind,
  expected: string | undefined,
  homePath: string,
) =>
  expected !== undefined && expected !== homePath
    ? Effect.fail(protoErr(driver, "The Claude history profile changed."))
    : Effect.void;

// Measures output tok/s between first content_block_delta and message_delta (requiring >=2 chunks so
// single-packet bursts do not produce bogus rates); WeakMaps tie lifetimes to query/message objects.
export function createClaudeStreamRateTracker(
  optionalOutputTokens: (v: unknown) => number | undefined,
) {
  const rates = new WeakMap<SDKMessage, number>();
  const timings = new WeakMap<
    object,
    { firstContentAt?: DateTime.Utc; multipleChunks?: boolean }
  >();
  return {
    get: (msg: SDKMessage) => rates.get(msg),
    observe: Effect.fnUntraced(function* (queryKey: object, msg: SDKMessage) {
      if (msg.type !== "stream_event" || msg.parent_tool_use_id) return;
      const { event } = msg;
      if (event.type === "message_start") return void timings.set(queryKey, {});
      const timing = timings.get(queryKey);
      if (!timing) return;
      if (event.type === "content_block_delta") {
        if (timing.firstContentAt) timing.multipleChunks = true;
        else timing.firstContentAt = yield* DateTime.now;
      } else if (event.type === "message_delta" && timing.firstContentAt && timing.multipleChunks) {
        const out = optionalOutputTokens(event.usage?.output_tokens);
        const elapsed =
          (yield* DateTime.now).epochMilliseconds - timing.firstContentAt.epochMilliseconds;
        if (out !== undefined && elapsed > 0) rates.set(msg, (1000 * out) / elapsed);
      }
    }),
  };
}

export function makeClaudeNativeHistoryMethods<E1, E2, E3>(i: {
  readonly driver: C.ProviderDriverKind;
  readonly homePath: string;
  readonly cwd: string | null;
  readonly fallbackThreadId: C.ThreadId | undefined;
  readonly readHistoryOnly: boolean | undefined;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly getNativeThreadId: (pt: PT) => Effect.Effect<string, E1>;
  readonly runWorker: (args: {
    readonly method: "getSessionMessages" | "deleteSession";
    readonly sessionId: string;
    readonly dir?: string;
  }) => Effect.Effect<unknown, E2>;
  readonly decodeMessages: (raw: unknown) => Effect.Effect<ReadonlyArray<HistMsg>, E3>;
}) {
  const readMessages = (sessionId: string) =>
    i.runWorker({ method: "getSessionMessages", sessionId }).pipe(Effect.flatMap(i.decodeMessages));
  const deleteSession = (sessionId: string, dir?: string) =>
    i.runWorker({ method: "deleteSession", sessionId, ...(dir ? { dir } : {}) });
  return {
    readMessages,
    deleteSession,
    deleteNativeHistory: (sessionId: string) =>
      deleteSession(sessionId, i.cwd ?? undefined).pipe(
        Effect.asVoid,
        Effect.mapError((cause) =>
          protoErr(i.driver, "Could not delete native session history", cause),
        ),
      ),
    readThreadSnapshot: Effect.fn("ClaudeAdapter.readThreadSnapshot")(
      function* ({ providerThread }: { readonly providerThread: PT }) {
        const sessionId = yield* i.getNativeThreadId(providerThread);
        const rows = yield* readMessages(sessionId);
        const history = yield* Effect.tryPromise({
          try: () => readClaudeTranscriptTimes(i.homePath, sessionId),
          catch: (cause) =>
            protoErr(i.driver, "Could not read Claude transcript timestamps.", cause),
        });
        const messages: C.OrchestrationV2ConversationMessage[] = [];
        const reasoningMessageIds: C.MessageId[] = [];
        const nativeCursorByMessage = new Map<string, string>();
        const tools = new Map<string, PA.ProviderHistoryTool>();
        for (const row of rows) {
          if (row.type !== "assistant" && row.type !== "user") continue;
          const c = row.message.content;
          const blocks =
            typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? c : [];
          for (const [index, block] of blocks.entries()) {
            // Tool call/result pairing is only populated in readHistoryOnly imports, anchored to the prior message.
            if (
              i.readHistoryOnly &&
              block?.type === "tool_use" &&
              typeof block.id === "string" &&
              typeof block.name === "string"
            ) {
              const anchor = messages.at(-1);
              if (anchor) {
                tools.set(block.id, {
                  nativeId: block.id,
                  afterMessageId: anchor.id,
                  status: "completed",
                  detail: { type: "dynamic_tool", toolName: block.name, input: block.input },
                });
              }
            } else if (
              i.readHistoryOnly &&
              block?.type === "tool_result" &&
              typeof block.tool_use_id === "string"
            ) {
              const call = tools.get(block.tool_use_id);
              if (call?.detail.type === "dynamic_tool") {
                tools.set(block.tool_use_id, {
                  ...call,
                  status: block.is_error ? "failed" : "completed",
                  detail: { ...call.detail, output: block.content },
                });
              }
            }
            const reasoning = block?.type === "thinking" && row.type === "assistant";
            const text = reasoning
              ? block.thinking
              : block?.type === "text"
                ? block.text
                : undefined;
            if (typeof text !== "string" || !text.trim()) continue;
            const id = i.idAllocator.derive.messageFromProviderItem({
              driver: i.driver,
              nativeItemId: `${row.uuid}:${index}`,
            });
            const at = Option.getOrElse(
              DateTime.make(history.times.get(row.uuid) ?? ""),
              () => providerThread.createdAt,
            );
            if (reasoning) reasoningMessageIds.push(id);
            nativeCursorByMessage.set(id, row.uuid);
            messages.push({
              id,
              threadId: providerThread.appThreadId ?? i.fallbackThreadId!,
              nodeId: null,
              runId: null,
              createdBy: row.type === "user" ? "user" : "agent",
              creationSource: "provider",
              role: row.type,
              text,
              attachments: [],
              streaming: false,
              createdAt: at,
              updatedAt: at,
            });
          }
        }
        return {
          providerThread,
          messages,
          reasoningMessageIds,
          runtimeRequests: [],
          ...(history.file ? { transcriptPath: history.file } : {}),
          historyProfile: i.homePath,
          ...(history.missing && rows.length === 0 ? { historyMissing: true as const } : {}),
          retainedHistoryIds: rows.map((r) => r.uuid),
          nativeCursorByMessage,
          historyTools: [...tools.values()],
        };
      },
      (effect, { providerThread }) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new PA.ProviderAdapterReadThreadSnapshotError({
                driver: i.driver,
                providerThreadId: providerThread.id,
                cause,
              }),
          ),
        ),
    ),
  };
}

// Thread-start rollback on an imported transcript finds the last assistant message strictly before the
// first managed user prompt (preceding the earliest terminal turn cursor) so prior history stays intact.
export const resolveClaudeRewindCursorForRollback = Effect.fn(
  "ClaudeNativeHistory.resolveRewindCursorForRollback",
)(function* <E>(i: {
  readonly driver: C.ProviderDriverKind;
  readonly hasRewindTranscript: boolean;
  readonly targetType: "thread_start" | "provider_turn";
  readonly resumeSessionAt: string | null;
  readonly nativeThreadId: string;
  readonly providerThreadTurns: ReadonlyArray<Turn>;
  readonly isTerminalTurn: (turn: Turn) => boolean;
  readonly getTurnCursor: (turn: Turn) => string | null;
  readonly readMessages: (sessionId: string) => Effect.Effect<ReadonlyArray<HistMsg>, E>;
}) {
  let cursor = i.resumeSessionAt;
  if (i.hasRewindTranscript && i.targetType === "thread_start" && !cursor) {
    const history = yield* i.readMessages(i.nativeThreadId);
    const earliest = i.providerThreadTurns
      .filter(i.isTerminalTurn)
      .toSorted((a, b) => a.ordinal - b.ordinal)[0];
    const earliestCursor = earliest && i.getTurnCursor(earliest);
    const end = earliestCursor ? history.findIndex((r) => r.uuid === earliestCursor) : -1;
    const start = history
      .slice(0, Math.max(end, 0))
      .findLastIndex(
        (r) =>
          r.type === "user" &&
          (typeof r.message.content === "string" ||
            (Array.isArray(r.message.content) &&
              r.message.content.some(
                (p) => p?.type === "text" || p?.type === "image" || p?.type === "document",
              ))),
      );
    if (start < 0)
      return yield* protoErr(
        i.driver,
        "Cannot identify the first managed prompt in this Claude transcript.",
      );
    cursor = history.slice(0, start).findLast((r) => r.type === "assistant")?.uuid ?? null;
  }
  if (i.hasRewindTranscript && i.targetType === "provider_turn" && !cursor)
    return yield* protoErr(
      i.driver,
      "No native assistant cursor was recorded for this Claude checkpoint.",
    );
  return cursor;
});
