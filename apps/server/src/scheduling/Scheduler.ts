import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { forkParked, withoutParentSpan } from "../serverActivation.ts";

export class Scheduler extends Context.Service<
  Scheduler,
  {
    readonly register: <E, R>(
      name: string,
      runDueWork: Effect.Effect<void, E, R>,
      waitForWork?: Effect.Effect<void>,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
  }
>()("t3/scheduling/Scheduler") {}

const register: Scheduler["Service"]["register"] = Effect.fnUntraced(function* <E, R>(
  name: string,
  runDueWork: Effect.Effect<void, E, R>,
  waitForWork = Effect.sleep("5 seconds"),
) {
  const run = runDueWork.pipe(
    withoutParentSpan,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning("Scheduler source failed", { source: name, cause }),
    ),
  );
  // Due work waits for startup recovery, which would cancel runs it started.
  yield* forkParked(run.pipe(Effect.andThen(waitForWork), Effect.forever));
});
export const layer = Layer.succeed(Scheduler, { register });
