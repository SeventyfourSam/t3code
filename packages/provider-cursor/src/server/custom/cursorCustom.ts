import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { ReadSubscriptionQuota } from "@t3tools/provider-core/server/managedProvider";
import * as Effect from "effect/Effect";

import { loadCursorSdk } from "../sdk.ts";

export function withOptionalCursorQuota<Snapshot, U, E, R>(
  snapshot: Snapshot,
  readLimits: () => Effect.Effect<U, E, R>,
) {
  return ReadSubscriptionQuota.pipe(
    Effect.flatMap((quota) =>
      quota
        ? readLimits().pipe(Effect.map((usageLimits) => ({ ...snapshot, usageLimits })))
        : Effect.succeed(snapshot),
    ),
  );
}

export function makeCursorDeleteNativeHistory<E, R>(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly readApiKey: Effect.Effect<string | undefined, E, R>;
}) {
  const wrapError = (cause: unknown) =>
    new ProviderDriverError({
      driver: input.driver,
      instanceId: input.instanceId,
      detail: "Could not delete Cursor agent history.",
      cause,
    });
  return Effect.fn("CursorDriver.deleteNativeHistory")(function* ({
    cwd,
    nativeId,
  }: {
    readonly cwd: string;
    readonly nativeId: string;
  }) {
    const apiKey = yield* input.readApiKey;
    yield* Effect.tryPromise({
      try: () => loadCursorSdk().Agent.delete(nativeId, { cwd, ...(apiKey ? { apiKey } : {}) }),
      catch: wrapError,
    });
  }, Effect.mapError(wrapError));
}
