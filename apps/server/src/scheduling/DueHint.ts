import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Queue from "effect/Queue";

// Reconcile the database occasionally even when a writer did not signal a change.
const DUE_HINT_MAX_AGE_MS = 10 * 60 * 1_000;

/**
 * Remembers when a poller next has work so idle scheduler ticks skip SQL.
 * `invalidate` after every write that can move work earlier; a tick records
 * only if no write happened since it read `version`.
 */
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
          hint !== null && hint.dueAtMs > nowMs && nowMs - hint.checkedAtMs < DUE_HINT_MAX_AGE_MS,
      ),
    record: (readVersion: number, dueAtMs: number, nowMs: number) =>
      Effect.sync(() => {
        if (readVersion === version) hint = { dueAtMs, checkedAtMs: nowMs };
      }),
  };
});
