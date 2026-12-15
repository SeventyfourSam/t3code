import type { ProviderDriverKind } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

const err = (driver: ProviderDriverKind) => (cause: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver,
    detail: "Could not delete native session history",
    cause,
  });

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
