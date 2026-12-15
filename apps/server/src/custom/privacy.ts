/**
 * Local-only privacy overrides disabling analytics telemetry, tracing, idle lease polling, and native resource collection.
 * Hooked from `server.ts` (`analytics`, `observability`, `nativeTelemetryDisabled`) and `background/BackgroundPolicy.ts` (`disableIdleLeasePolling`).
 * Substitutes Effect layers with pretty console logging and static unavailable-telemetry stubs without modifying upstream callers.
 */
import * as Effect from "effect/Effect";
import { constant } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";

import * as ServerConfig from "../config.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import { consolePretty } from "../serverLogger.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";

export const disableIdleLeasePolling = true;

const localLogger = Layer.unwrap(
  Effect.map(ServerConfig.ServerConfig, (config) =>
    Layer.mergeAll(
      Logger.layer([consolePretty()], { mergeWithExisting: false }),
      Layer.succeed(References.MinimumLogLevel, config.logLevel),
    ),
  ),
);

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

const DISABLED_TELEMETRY_REASON = "Resource collection is disabled.";
const disabledTelemetryError = Effect.fail(
  new NativeTelemetryClient.NativeTelemetryUnavailable({ reason: DISABLED_TELEMETRY_REASON }),
);

export const nativeTelemetryDisabled = NativeTelemetryClient.layerTest({
  capabilities: disabledTelemetryError,
  readHistory: () => disabledTelemetryError,
  sampleNow: disabledTelemetryError,
  processTable: disabledTelemetryError,
  health: Effect.succeed({
    status: "unavailable",
    hello: Option.none(),
    lastSampleAt: Option.none(),
    lastError: Option.some(DISABLED_TELEMETRY_REASON),
    restartCount: 0,
    sampleIntervalMs: 30_000,
  }),
});
