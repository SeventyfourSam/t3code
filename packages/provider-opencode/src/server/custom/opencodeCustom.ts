/**
 * Idempotent native-session deletion helpers for OpenCode v1 and v2 adapters. Hooked into
 * `packages/provider-opencode/src/server/adapter.ts` and `v2/adapter.ts` for core pruning.
 */
import type { ProviderDriverKind } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

const err = (driver: ProviderDriverKind) => (cause: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver,
    detail: "Could not delete native session history",
    cause,
  });

// Treats HTTP 404 or matched not-found errors as already-pruned success; fails if body !== true.
export const deleteOpenCodeV1NativeHistory = <E>(
  driver: ProviderDriverKind,
  del: Effect.Effect<{ readonly response: { readonly status: number }; readonly data: unknown }, E>,
  isNotFound: (error: unknown) => boolean,
) =>
  del.pipe(
    Effect.flatMap((r) =>
      r.response.status === 404 || r.data === true
        ? Effect.void
        : Effect.fail("OpenCode did not confirm deletion"),
    ),
    Effect.catchIf(isNotFound, () => Effect.void),
    Effect.mapError(err(driver)),
  );

// Treats `SessionNotFoundError` as already-pruned success so retries remain idempotent.
export const deleteOpenCodeV2NativeHistory = <E extends { readonly _tag: string }>(
  driver: ProviderDriverKind,
  remove: Effect.Effect<unknown, E>,
) =>
  remove.pipe(
    Effect.catchIf(
      (e): e is E => e._tag === "SessionNotFoundError",
      () => Effect.void,
    ),
    Effect.asVoid,
    Effect.mapError(err(driver)),
  );
