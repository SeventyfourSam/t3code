import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  extractProxyPorts,
  hasEstablishedUpstreamTcpConnection,
} from "../processUpstreamConnection.ts";

const codexDescendantsPageSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      source: Schema.Struct({
        subAgent: Schema.Struct({
          thread_spawn: Schema.Struct({ parent_thread_id: Schema.String }),
        }),
      }),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});

export const assertCodexHistoryProfile = (
  driver: ProviderDriverKind,
  expectedHistoryProfile: string | undefined,
  historyProfile: string | undefined,
) =>
  expectedHistoryProfile !== undefined && expectedHistoryProfile !== historyProfile
    ? Effect.fail(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: "The Codex history profile changed.",
        }),
      )
    : Effect.void;

export function makeCodexUpstreamConnectionCheck(
  pid: number | undefined,
  env: NodeJS.ProcessEnv | undefined,
) {
  return pid === undefined
    ? {}
    : {
        hasActiveUpstreamConnection: hasEstablishedUpstreamTcpConnection({
          pid,
          proxyPorts: extractProxyPorts({ ...process.env, ...env }),
        }),
      };
}

export const listCodexNativeDescendants = Effect.fn("CodexAdapter.listNativeDescendants")(
  function* <E>(input: {
    readonly driver: ProviderDriverKind;
    readonly ensureInitialized: Effect.Effect<unknown, E>;
    readonly client: Pick<CodexClient.CodexAppServerClient["Service"], "raw">;
    readonly nativeId: string;
  }) {
    yield* input.ensureInitialized;
    const parents = new Map<string, string>();
    for (const archived of [false, true]) {
      let cursor: string | null = null;
      const visited = new Set<string | null>();
      do {
        if (visited.has(cursor)) return yield* Effect.fail("Repeated thread/list cursor.");
        visited.add(cursor);
        const page: typeof codexDescendantsPageSchema.Type = yield* input.client.raw
          .request("thread/list", {
            ancestorThreadId: input.nativeId,
            sourceKinds: ["subAgentThreadSpawn"],
            archived,
            limit: 100,
            cursor,
          })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(codexDescendantsPageSchema)));
        for (const child of page.data) {
          parents.set(child.id, child.source.subAgent.thread_spawn.parent_thread_id);
        }
        cursor = page.nextCursor;
      } while (cursor !== null);
    }
    for (const child of parents.keys()) {
      const seen = new Set<string>();
      let id: string | undefined = child;
      while (id !== input.nativeId) {
        if (!id || seen.has(id))
          return yield* Effect.fail("Unverified Codex child session ancestry.");
        seen.add(id);
        id = parents.get(id);
      }
    }
    return [...parents.keys()];
  },
  (effect, input) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: input.driver,
            detail: "Could not list the native session's descendants",
            cause,
          }),
      ),
    ),
);

export const deleteCodexNativeHistory = Effect.fn("CodexAdapter.deleteNativeHistory")(
  function* <E>(input: {
    readonly driver: ProviderDriverKind;
    readonly ensureInitialized: Effect.Effect<unknown, E>;
    readonly client: Pick<CodexClient.CodexAppServerClient["Service"], "raw">;
    readonly nativeId: string;
  }) {
    yield* input.ensureInitialized;
    yield* input.client.raw.request("thread/delete", { threadId: input.nativeId }).pipe(
      Effect.catchIf(
        (error) =>
          error._tag === "CodexAppServerRequestError" &&
          error.code === -32600 &&
          error.errorMessage === `thread not found: ${input.nativeId}`,
        () => Effect.void,
      ),
    );
  },
  (effect, input) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: input.driver,
            detail: "Could not delete native session history",
            cause,
          }),
      ),
    ),
);

type CodexTurnItem = CodexSchema.V2ThreadTurnsListResponse["data"][number]["items"][number];

interface CodexSnapshotHelpers<E1, E2> {
  readonly driver: ProviderDriverKind;
  readonly fallbackThreadId: ThreadId | undefined;
  readonly readHistoryOnly: boolean | undefined;
  readonly getHistoryProfile: () => string | undefined;
  readonly getNativeThreadId: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<string, E1>;
  readonly ensureInitialized: Effect.Effect<unknown, E2>;
  readonly client: Pick<CodexClient.CodexAppServerClient["Service"], "request" | "raw">;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly codexTimestamp: (value: number) => DateTime.Utc;
  readonly codexItemStatus: (status: "completed" | "declined" | "failed" | "inProgress") => {
    readonly turnItem: OrchestrationV2TurnItem["status"];
  };
  readonly codexFileChangePatch: (
    changes: Extract<CodexTurnItem, { readonly type: "fileChange" }>["changes"],
  ) => string;
  readonly webSearchPatterns: (
    item: Extract<CodexTurnItem, { readonly type: "webSearch" }>,
  ) => ReadonlyArray<string>;
  readonly codexMcpToolOutput: (
    item: Extract<CodexTurnItem, { readonly type: "mcpToolCall" }>,
  ) => unknown;
  readonly codexDynamicToolOutput: (
    item: Extract<CodexTurnItem, { readonly type: "dynamicToolCall" }>,
  ) => unknown;
}

export const readCodexNativeThreadSnapshot = Effect.fn("CodexAdapter.readNativeThreadSnapshot")(
  function* <E1, E2>(
    input: Omit<CodexSnapshotHelpers<E1, E2>, "getHistoryProfile" | "client"> & {
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly historyProfile: string | undefined;
      readonly client: Pick<CodexClient.CodexAppServerClient["Service"], "request">;
    },
  ) {
    const {
      driver,
      providerThread: inputProviderThread,
      fallbackThreadId,
      readHistoryOnly,
      historyProfile,
      getNativeThreadId,
      ensureInitialized,
      client,
      idAllocator,
      codexTimestamp,
      codexItemStatus,
      codexFileChangePatch,
      webSearchPatterns,
      codexMcpToolOutput,
      codexDynamicToolOutput,
    } = input;
    const threadId = yield* getNativeThreadId(inputProviderThread);
    const response = yield* ensureInitialized.pipe(
      Effect.andThen(client.request("thread/read", { threadId, includeTurns: !readHistoryOnly })),
      Effect.catchIf(
        (cause) =>
          readHistoryOnly === true &&
          typeof cause === "object" &&
          cause !== null &&
          "_tag" in cause &&
          cause._tag === "CodexAppServerRequestError" &&
          "code" in cause &&
          cause.code === -32600 &&
          "errorMessage" in cause &&
          typeof cause.errorMessage === "string" &&
          [`no rollout found for thread id ${threadId}`, `thread not found: ${threadId}`].includes(
            cause.errorMessage,
          ),
        () => Effect.succeed(null),
      ),
    );
    if (response === null) {
      return {
        providerThread: inputProviderThread,
        messages: [],
        runtimeRequests: [],
        ...(historyProfile ? { historyProfile, historyMissing: true as const } : {}),
      } satisfies ProviderAdapter.ProviderAdapterThreadSnapshot;
    }
    const providerThread = {
      ...inputProviderThread,
      nativeThreadRef: { driver, nativeId: response.thread.id, strength: "strong" as const },
      updatedAt: codexTimestamp(response.thread.updatedAt),
    };
    if (!readHistoryOnly) {
      return {
        providerThread,
        messages: [],
        runtimeRequests: [],
        providerPayload: response.thread,
      } satisfies ProviderAdapter.ProviderAdapterThreadSnapshot;
    }
    let turns = response.thread.turns;
    if (response.thread.historyMode === "paginated") {
      const saved: Array<CodexSchema.V2ThreadTurnsListResponse["data"][number]> = [];
      const visited = new Set<string | null>();
      let cursor: string | null = null;
      do {
        if (visited.has(cursor)) return yield* Effect.fail("Repeated Codex turn page.");
        visited.add(cursor);
        const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request(
          "thread/turns/list",
          { threadId, cursor, limit: 50, sortDirection: "asc", itemsView: "full" },
        );
        saved.push(...page.data);
        cursor = page.nextCursor ?? null;
      } while (cursor !== null);
      turns = saved;
    } else {
      turns = (yield* client.request("thread/read", { threadId, includeTurns: true })).thread.turns;
    }
    const finished = turns.filter((turn) => turn.status === "completed");
    const deriveId = (nativeItemId: string) =>
      idAllocator.derive.messageFromProviderItem({ driver, nativeItemId });
    const historyTools: ProviderAdapter.ProviderHistoryTool[] = [];
    const messages: OrchestrationV2ConversationMessage[] = [];
    const reasoningMessageIds: OrchestrationV2ConversationMessage["id"][] = [];
    const nativeCursorByMessage = new Map<string, string>();

    for (const turn of finished) {
      let afterMessageId: OrchestrationV2ConversationMessage["id"] | undefined;
      const at = codexTimestamp(turn.startedAt ?? response.thread.createdAt);
      for (const item of turn.items) {
        const msgId = deriveId(item.id);
        nativeCursorByMessage.set(msgId, turn.id);
        if (
          item.type === "userMessage" ||
          item.type === "agentMessage" ||
          item.type === "reasoning"
        ) {
          afterMessageId = msgId;
          if (item.type === "reasoning") reasoningMessageIds.push(msgId);
          const text =
            item.type === "agentMessage"
              ? item.text
              : item.type === "reasoning"
                ? (item.summary?.length ? item.summary : (item.content ?? [])).join("\n")
                : item.content
                    .flatMap((part) => (part.type === "text" ? [part.text] : []))
                    .join("\n");
          if (text.trim()) {
            messages.push({
              id: msgId,
              threadId: inputProviderThread.appThreadId ?? fallbackThreadId!,
              nodeId: null,
              runId: null,
              createdBy: item.type === "userMessage" ? "user" : "agent",
              creationSource: "provider",
              role: item.type === "userMessage" ? "user" : "assistant",
              text,
              attachments: [],
              streaming: false,
              createdAt: at,
              updatedAt: at,
            });
          }
          continue;
        }
        if (!afterMessageId) continue;
        const anchor = { nativeId: item.id, afterMessageId };
        if (item.type === "commandExecution") {
          historyTools.push({
            ...anchor,
            status: codexItemStatus(item.status).turnItem,
            detail: {
              type: "command_execution",
              input: item.command,
              ...(item.aggregatedOutput != null && { output: item.aggregatedOutput }),
              ...(item.exitCode != null && { exitCode: item.exitCode }),
            },
          });
        } else if (item.type === "fileChange" && item.changes[0]) {
          historyTools.push({
            ...anchor,
            status: codexItemStatus(item.status).turnItem,
            detail: {
              type: "file_change",
              fileName: item.changes[0].path,
              diffStr:
                item.changes.length > 1 ||
                (item.changes[0].kind.type !== "update" && item.changes[0].diff.length > 0)
                  ? codexFileChangePatch(item.changes)
                  : item.changes[0].diff,
            },
          });
        } else if (item.type === "webSearch") {
          historyTools.push({
            ...anchor,
            status: "completed",
            detail: { type: "web_search", patterns: webSearchPatterns(item) },
          });
        } else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") {
          historyTools.push({
            ...anchor,
            status: codexItemStatus(item.status).turnItem,
            detail: {
              type: "dynamic_tool",
              toolName: item.type === "mcpToolCall" ? `${item.server}.${item.tool}` : item.tool,
              input: item.arguments,
              output:
                item.type === "mcpToolCall"
                  ? codexMcpToolOutput(item)
                  : codexDynamicToolOutput(item),
            },
          });
        }
      }
    }
    return {
      providerThread,
      messages,
      reasoningMessageIds,
      runtimeRequests: [],
      ...(response.thread.path ? { transcriptPath: response.thread.path } : {}),
      ...(historyProfile ? { historyProfile } : {}),
      retainedHistoryIds: turns.map((turn) => turn.id),
      historyTools,
      nativeCursorByMessage,
      providerPayload: { ...response.thread, turns },
    } satisfies ProviderAdapter.ProviderAdapterThreadSnapshot;
  },
);

export function makeCodexNativeHistoryMethods<E>(input: {
  readonly driver: ProviderDriverKind;
  readonly ensureInitialized: Effect.Effect<unknown, E>;
  readonly client: Pick<CodexClient.CodexAppServerClient["Service"], "raw">;
}) {
  return {
    listNativeDescendants: (nativeId: string) => listCodexNativeDescendants({ ...input, nativeId }),
    deleteNativeHistory: (nativeId: string) => deleteCodexNativeHistory({ ...input, nativeId }),
  };
}
