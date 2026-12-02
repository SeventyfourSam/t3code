import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Effect from "effect/Effect";

/** Other app-server clients can append turns between a T3 checkpoint and this request. */
export const revertCodexThreadAfter = Effect.fn("revertCodexThreadAfter")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  threadId: string,
  retainedTurnId: string,
) {
  let cursor: string | null = null;
  let next: string | undefined;
  const seen = new Set<string | null>();
  do {
    if (seen.has(cursor))
      return yield* CodexErrors.CodexAppServerRequestError.internalError(
        "Repeated native turn cursor.",
      );
    seen.add(cursor);
    const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      limit: 100,
      sortDirection: "desc",
      itemsView: "summary",
    });
    for (const turn of page.data) {
      if (turn.id === retainedTurnId) {
        return next === undefined
          ? yield* client.request("thread/read", { threadId, includeTurns: false })
          : yield* client.request("thread/revert", { threadId, beforeTurnId: next });
      }
      next = turn.id;
    }
    cursor = page.nextCursor ?? null;
  } while (cursor !== null);
  return yield* CodexErrors.CodexAppServerRequestError.internalError(
    "The native checkpoint turn is absent.",
  );
});

export const revertCodexThread = Effect.fn("revertCodexThread")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  threadId: string,
  numTurns: number,
) {
  let remaining = numTurns;
  let beforeTurnId: string | undefined;
  let cursor: string | null = null;
  const visited = new Set<string | null>();
  while (remaining > 0) {
    if (visited.has(cursor)) {
      return yield* CodexErrors.CodexAppServerRequestError.internalError(
        "Thread history pagination repeated a cursor.",
        undefined,
        { method: "thread/turns/list", operation: "decode-payload" },
      );
    }
    visited.add(cursor);
    const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      limit: Math.min(remaining, 100),
      sortDirection: "desc",
      itemsView: "summary",
    });
    for (const turn of page.data) {
      beforeTurnId = turn.id;
      if (--remaining === 0) break;
    }
    cursor = page.nextCursor ?? null;
    if (cursor === null) break;
  }
  return beforeTurnId === undefined
    ? yield* client.request("thread/read", { threadId, includeTurns: false })
    : yield* client.request("thread/revert", { threadId, beforeTurnId });
});
