import * as Effect from "effect/Effect";
import { constant } from "effect/Function";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import { localLogger } from "../serverLogger.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";

export const analytics = Layer.succeed(AnalyticsService, {
  record: constant(Effect.succeed(false)),
  recordOwners: constant(Effect.void),
  flush: Effect.void,
});

export const observability = Layer.mergeAll(
  localLogger,
  Layer.succeed(References.TracerEnabled, false),
  Layer.succeed(References.TracerTimingEnabled, false),
);
