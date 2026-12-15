import type { ProviderDriverKind } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

const deleteHistoryError = (driver: ProviderDriverKind) => (cause: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver,
    detail: "Could not delete native session history",
    cause,
  });

export function deleteOpenCodeV1NativeHistory<E>(input: {
  readonly driver: ProviderDriverKind;
  readonly runDelete: () => Effect.Effect<
    { readonly response: { readonly status: number }; readonly data: unknown },
    E
  >;
  readonly isNotFound: (error: unknown) => boolean;
}) {
  return input.runDelete().pipe(
    Effect.flatMap((response) =>
      response.response.status === 404 || response.data === true
        ? Effect.void
        : Effect.fail("OpenCode did not confirm deletion"),
    ),
    Effect.catchIf(input.isNotFound, () => Effect.void),
    Effect.mapError(deleteHistoryError(input.driver)),
  );
}

export function deleteOpenCodeV2NativeHistory<E extends { readonly _tag: string }>(input: {
  readonly driver: ProviderDriverKind;
  readonly runRemove: () => Effect.Effect<unknown, E>;
}) {
  return input.runRemove().pipe(
    Effect.catchIf(
      (error): error is E => error._tag === "SessionNotFoundError",
      () => Effect.void,
    ),
    Effect.asVoid,
    Effect.mapError(deleteHistoryError(input.driver)),
  );
}
