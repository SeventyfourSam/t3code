import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import { forkParked, withoutParentSpan } from "../../serverActivation.ts";

export const forkCustomScheduledWork = <E, R>(
  name: string,
  runDueWork: Effect.Effect<void, E, R>,
  waitForWork: Effect.Effect<void>,
) =>
  forkParked(
    runDueWork.pipe(
      withoutParentSpan,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Scheduler source failed", { source: name, cause }),
      ),
      Effect.andThen(waitForWork),
      Effect.forever,
    ),
  );

const DUE_HINT_MAX_AGE_MS = 10 * 60 * 1_000;

export const make = Effect.gen(function* () {
  const changed = yield* Queue.sliding<void>(1);
  let version = 0;
  let hint: { readonly dueAtMs: number; readonly checkedAtMs: number } | null = null;
  return {
    invalidate: Effect.sync(() => {
      version++;
      hint = null;
    }).pipe(Effect.andThen(Queue.offer(changed, undefined)), Effect.asVoid),
    waitForWork: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const delay =
        hint === null ? 5000 : Math.min(hint.dueAtMs, hint.checkedAtMs + DUE_HINT_MAX_AGE_MS) - now;
      yield* Queue.take(changed).pipe(Effect.timeoutOption(delay > 0 ? delay : 5000));
    }),
    version: Effect.sync(() => version),
    isIdle: (nowMs: number) =>
      Effect.sync(
        () =>
          hint !== null && nowMs < hint.dueAtMs && nowMs - hint.checkedAtMs < DUE_HINT_MAX_AGE_MS,
      ),
    record: (readVersion: number, dueAtMs: number, checkedAtMs: number) =>
      Effect.sync(() => {
        if (readVersion === version) hint = { dueAtMs, checkedAtMs };
      }),
  };
});
