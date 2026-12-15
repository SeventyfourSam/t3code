/**
 * Custom Cursor driver helpers gating subscription-quota reads behind `ReadSubscriptionQuota` and
 * deleting native Cursor agent sessions. Imported by `packages/provider-cursor/src/server/driver.ts`.
 */
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { ReadSubscriptionQuota } from "@t3tools/provider-core/server/managedProvider";
import * as Effect from "effect/Effect";

import { loadCursorSdk } from "../sdk.ts";

// Skips the Cursor quota fetch when `ReadSubscriptionQuota` is false to avoid idle network traffic.
export const withOptionalCursorQuota = <S, U, E, R>(
  snapshot: S,
  readLimits: Effect.Effect<U, E, R>,
) =>
  ReadSubscriptionQuota.pipe(
    Effect.flatMap((q) =>
      q
        ? readLimits.pipe(Effect.map((usageLimits) => ({ ...snapshot, usageLimits })))
        : Effect.succeed(snapshot),
    ),
  );

export function makeCursorDeleteNativeHistory<E, R>(
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  readApiKey: Effect.Effect<string | undefined, E, R>,
) {
  const wrap = (cause: unknown) =>
    new ProviderDriverError({
      driver,
      instanceId,
      detail: "Could not delete Cursor agent history.",
      cause,
    });
  return Effect.fn("CursorDriver.deleteNativeHistory")(function* (input: {
    readonly cwd: string;
    readonly nativeId: string;
  }) {
    const apiKey = yield* readApiKey;
    yield* Effect.tryPromise({
      try: () =>
        loadCursorSdk().Agent.delete(input.nativeId, {
          cwd: input.cwd,
          ...(apiKey ? { apiKey } : {}),
        }),
      catch: wrap,
    });
  }, Effect.mapError(wrap));
}
