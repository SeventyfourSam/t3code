import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
  ProviderDriverKind,
  ThreadId,
  ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { AcpAdapterFlavor } from "../adapter.ts";

export function makeDeleteAcpStoredSession(input: {
  readonly flavor: Pick<AcpAdapterFlavor, "makeRuntime">;
  readonly driver: ProviderDriverKind;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}) {
  return Effect.fn("AcpAdapter.deleteStoredSession")(
    function* (cwd: string, nativeId: string) {
      const runtime = yield* input.flavor.makeRuntime({
        cwd,
        mcpServers: [],
        clientCapabilities: {},
        clientInfo: { name: "t3-code", version: "0.0.0" },
        runtimePolicy: { cwd, runtimeMode: "approval-required", interactionMode: "default" },
        protocolLogging: { logIncoming: false, logOutgoing: false, logger: () => Effect.void },
        onTermination: () => Effect.void,
      });
      yield* runtime.deleteSession(nativeId);
    },
    Effect.provideService(SecureRandom.SecureRandom, input.random),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
    Effect.scoped,
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: input.driver,
          detail: "The ACP agent could not delete its saved session",
          cause,
        }),
    ),
  );
}

const TOKEN_USAGE_KEYS = [
  "usedTokens",
  "maxTokens",
  "inputTokens",
  "cachedInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
  "outputTokensPerSecond",
] as const;

export function makeRefreshAcpLiveTokenUsage<
  Context extends {
    readonly nativeThreadId: string;
    readonly contextUsage: ThreadTokenUsageSnapshot | null | undefined;
    readonly startedAt: DateTime.Utc;
    readonly finalized: boolean;
    readonly input: { readonly threadId: ThreadId };
    tokenUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
  },
>(input: {
  readonly driver: ProviderDriverKind;
  readonly readLiveTokenUsage: AcpAdapterFlavor["readLiveTokenUsage"];
  readonly providerTurnPayload: (
    context: Context,
    status: "running",
    completedAt: null,
  ) => OrchestrationV2ProviderTurn;
  readonly emitProviderTurnUpdated: (
    threadId: ThreadId,
    providerTurn: OrchestrationV2ProviderTurn,
  ) => Effect.Effect<void>;
}) {
  return Effect.fnUntraced(function* (context: Context, options?: { readonly emit?: boolean }) {
    if (input.readLiveTokenUsage === undefined) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const next = yield* input
      .readLiveTokenUsage({
        sessionId: context.nativeThreadId,
        contextUsage: context.contextUsage,
        minTimestampMs: context.startedAt.epochMilliseconds - 2_000,
        updatedAt,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (next === undefined) return;
    const prev = context.tokenUsage;
    if (prev !== undefined && TOKEN_USAGE_KEYS.every((k) => prev[k] === next[k])) return;
    context.tokenUsage = next;
    if (options?.emit !== false && !context.finalized) {
      yield* input.emitProviderTurnUpdated(
        context.input.threadId,
        input.providerTurnPayload(context, "running", null),
      );
    }
  });
}

export function acpSnapshotHistoryFields(
  readHistoryOnly: true | undefined,
  transcriptPath: string | undefined,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  loadedNativeIds: ReadonlyMap<string, string>,
) {
  return {
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(readHistoryOnly &&
    transcriptPath &&
    messages.length > 0 &&
    messages.every((m) => loadedNativeIds.has(m.id))
      ? {
          retainedHistoryIds: messages.map((m) => loadedNativeIds.get(m.id)!),
          nativeCursorByMessage: loadedNativeIds,
        }
      : {}),
  };
}
