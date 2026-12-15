/**
 * Custom ACP adapter helpers for deleting stored native sessions, polling live token usage, and
 * annotating read-only history snapshots. Imported by `packages/provider-acp/src/server/adapter.ts`.
 */
import type * as C from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { AcpAdapterFlavor } from "../adapter.ts";

// Spawns a short-lived scoped ACP runtime solely to invoke `deleteSession` during core pruning.
export const makeDeleteAcpStoredSession = (
  flavor: Pick<AcpAdapterFlavor, "makeRuntime">,
  driver: C.ProviderDriverKind,
  random: SecureRandom.SecureRandom["Service"],
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.fn("AcpAdapter.deleteStoredSession")(
    function* (cwd: string, nativeId: string) {
      const rt = yield* flavor.makeRuntime({
        cwd,
        mcpServers: [],
        clientCapabilities: {},
        clientInfo: { name: "t3-code", version: "0.0.0" },
        runtimePolicy: { cwd, runtimeMode: "approval-required", interactionMode: "default" },
        protocolLogging: { logIncoming: false, logOutgoing: false, logger: () => Effect.void },
        onTermination: () => Effect.void,
      });
      yield* rt.deleteSession(nativeId);
    },
    Effect.provideService(SecureRandom.SecureRandom, random),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.scoped,
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: "The ACP agent could not delete its saved session",
          cause,
        }),
    ),
  );

const TOKEN_KEYS =
  "usedTokens maxTokens inputTokens cachedInputTokens outputTokens reasoningOutputTokens outputTokensPerSecond".split(
    " ",
  ) as ReadonlyArray<keyof C.OrchestrationV2ProviderTurnTokenUsage>;

// Uses a 2s clock-skew grace window before `startedAt`, deduplicates unchanged token snapshots via
// `TOKEN_KEYS`, and suppresses emissions once `ctx.finalized` is set to avoid post-turn races.
export const makeRefreshAcpLiveTokenUsage = <
  Ctx extends {
    readonly nativeThreadId: string;
    readonly contextUsage: C.ThreadTokenUsageSnapshot | null | undefined;
    readonly startedAt: DateTime.Utc;
    readonly finalized: boolean;
    readonly input: { readonly threadId: C.ThreadId };
    tokenUsage: C.OrchestrationV2ProviderTurnTokenUsage | undefined;
  },
>(
  readLive: AcpAdapterFlavor["readLiveTokenUsage"],
  turnPayload: (ctx: Ctx, status: "running", completedAt: null) => C.OrchestrationV2ProviderTurn,
  emit: (threadId: C.ThreadId, turn: C.OrchestrationV2ProviderTurn) => Effect.Effect<void>,
) =>
  Effect.fnUntraced(function* (ctx: Ctx, options?: { readonly emit?: boolean }) {
    if (!readLive) return;
    const next = yield* readLive({
      sessionId: ctx.nativeThreadId,
      contextUsage: ctx.contextUsage,
      minTimestampMs: ctx.startedAt.epochMilliseconds - 2_000,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (!next || (ctx.tokenUsage && TOKEN_KEYS.every((k) => ctx.tokenUsage![k] === next[k])))
      return;
    ctx.tokenUsage = next;
    if (options?.emit !== false && !ctx.finalized) {
      yield* emit(ctx.input.threadId, turnPayload(ctx, "running", null));
    }
  });

// Only exposes `retainedHistoryIds`/`nativeCursorByMessage` when every loaded message mapped
// cleanly in read-history-only mode, preventing partial cursor maps from corrupting rollback bounds.
export const acpSnapshotHistoryFields = (
  readHistoryOnly: true | undefined,
  transcriptPath: string | undefined,
  messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>,
  loaded: ReadonlyMap<string, string>,
) => ({
  ...(transcriptPath ? { transcriptPath } : {}),
  ...(readHistoryOnly &&
  transcriptPath &&
  messages.length > 0 &&
  messages.every((m) => loaded.has(m.id))
    ? { retainedHistoryIds: messages.map((m) => loaded.get(m.id)!), nativeCursorByMessage: loaded }
    : {}),
});
