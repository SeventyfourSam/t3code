import type { ProviderDriverKind } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
        if (visited.has(cursor)) {
          return yield* Effect.fail("Repeated thread/list cursor.");
        }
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
        if (!id || seen.has(id)) {
          return yield* Effect.fail("Unverified Codex child session ancestry.");
        }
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
