import {
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderDriverKind,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { readClaudeTranscriptTimes } from "../../../provider/ClaudeSessionHistory.ts";

export interface ClaudeNativeHistoryMessage {
  readonly type: string;
  readonly uuid: string;
  readonly message: { readonly content: unknown; readonly model?: unknown };
}

export const readClaudeNativeThreadSnapshot = Effect.fn("ClaudeAdapter.readThreadSnapshot")(
  function* (input: {
    readonly driver: ProviderDriverKind;
    readonly homePath: string;
    readonly sessionId: string;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly fallbackThreadId: ThreadId | undefined;
    readonly readHistoryOnly: boolean | undefined;
    readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
    readonly rows: ReadonlyArray<ClaudeNativeHistoryMessage>;
  }) {
    const { driver, homePath, sessionId, providerThread, readHistoryOnly, idAllocator, rows } =
      input;
    const messages: OrchestrationV2ConversationMessage[] = [];
    const reasoningMessageIds: MessageId[] = [];
    const nativeCursorByMessage = new Map<string, string>();
    const tools = new Map<string, ProviderAdapter.ProviderHistoryTool>();
    const history = yield* Effect.tryPromise({
      try: () => readClaudeTranscriptTimes(homePath, sessionId),
      catch: (cause) =>
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: "Could not read Claude transcript timestamps.",
          cause,
        }),
    });
    for (const row of rows) {
      if (row.type !== "assistant" && row.type !== "user") continue;
      const content = row.message.content;
      const blocks =
        typeof content === "string"
          ? [{ type: "text", text: content }]
          : Array.isArray(content)
            ? content
            : [];
      for (const [index, block] of blocks.entries()) {
        if (
          readHistoryOnly &&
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
          readHistoryOnly &&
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
        const text = reasoning ? block.thinking : block?.type === "text" ? block.text : undefined;
        if (typeof text !== "string" || !text.trim()) continue;
        const id = idAllocator.derive.messageFromProviderItem({
          driver,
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
          threadId: providerThread.appThreadId ?? input.fallbackThreadId!,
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
      historyProfile: homePath,
      ...(history.missing && rows.length === 0 ? { historyMissing: true as const } : {}),
      retainedHistoryIds: rows.map((row) => row.uuid),
      nativeCursorByMessage,
      historyTools: [...tools.values()],
    };
  },
);

export const resolveClaudeThreadStartRewindCursor = Effect.fn(
  "ClaudeAdapter.resolveThreadStartRewindCursor",
)(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly providerThreadTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly isTerminalTurn: (turn: OrchestrationV2ProviderTurn) => boolean;
  readonly getTurnCursor: (turn: OrchestrationV2ProviderTurn) => string | null;
  readonly history: ReadonlyArray<ClaudeNativeHistoryMessage>;
}) {
  const earliest = input.providerThreadTurns
    .filter(input.isTerminalTurn)
    .toSorted((a, b) => a.ordinal - b.ordinal)[0];
  const cursor = earliest && input.getTurnCursor(earliest);
  const end = cursor ? input.history.findIndex((row) => row.uuid === cursor) : -1;
  const start = input.history
    .slice(0, Math.max(end, 0))
    .findLastIndex(
      (row) =>
        row.type === "user" &&
        (typeof row.message.content === "string" ||
          (Array.isArray(row.message.content) &&
            row.message.content.some(
              (part) =>
                part?.type === "text" || part?.type === "image" || part?.type === "document",
            ))),
    );
  if (start < 0) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: input.driver,
      detail: "Cannot identify the first managed prompt in this Claude transcript.",
    });
  }
  return input.history.slice(0, start).findLast((row) => row.type === "assistant")?.uuid ?? null;
});
