import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BarkNotificationService from "../notifications/BarkNotificationService.ts";
import * as ContextGuardianService from "../orchestration-v2/ContextGuardianService.ts";
import * as ContextRolloverService from "../orchestration-v2/ContextRolloverService.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as TrafficMonitorService from "../traffic/TrafficMonitorService.ts";
import * as UsageLimitSourcesCustom from "../usage/custom/UsageLimitSourcesCustom.ts";

export const layerCustomWorkers = Layer.mergeAll(
  Layer.effectDiscard(
    ContextGuardianService.make().pipe(Effect.flatMap((service) => service.start())),
  ).pipe(Layer.provide(ProjectionStoreV2.layer)),
  Layer.effectDiscard(
    BarkNotificationService.make().pipe(Effect.flatMap((service) => service.start())),
  ).pipe(Layer.provide(ProjectionStoreV2.layer)),
  TrafficMonitorService.layer,
  Layer.effectDiscard(
    ContextRolloverService.ContextRolloverService.pipe(
      Effect.flatMap((service) => service.start()),
    ),
  ),
  UsageLimitSourcesCustom.layerStartupRefresh,
);
