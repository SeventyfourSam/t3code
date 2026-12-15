/**
 * Custom scheduled worker mounted in `runtimeLayer.ts` (`layerProduction`) via `Scheduler.Scheduler`.
 * Uses `DueHintWait` wake hints invalidated by relevant domain events and server settings changes
 * to avoid polling SQLite when idle, sweeping due usage-limited threads to auto-arm recovery or resume runs.
 */
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DueHint from "../../scheduling/custom/DueHintWait.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ThreadManagement from "../ThreadManagementService.ts";
import { limitRecoveryCommand } from "../usageLimitRecovery.ts";

const affectsLimitRecovery = (e: OrchestrationV2DomainEvent) =>
  e.type.startsWith("thread.") ||
  e.type.startsWith("provider-session.") ||
  e.type === "run.created" ||
  e.type === "run.updated" ||
  e.type === "runtime-request.updated" ||
  (e.type === "turn-item.updated" && e.payload.type === "error");

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const scheduler = yield* Scheduler.Scheduler;
    const due = yield* DueHint.make;

    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (e) =>
        affectsLimitRecovery(e) ? due.invalidate : Effect.void,
      ),
    );
    yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));

    const sweep = Effect.fn("UsageLimitRecoveryWorkerCustom.sweep", { attributes: routineSpan })(
      function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        if (yield* due.isIdle(nowMs)) return;
        // Snapshot invalidation version before reading projections so concurrent events block stale sleep hints.
        const readVersion = yield* due.version;
        const { autoResumeLimitedThreads: autoResume, snoozeLimitedThreads: snooze } =
          yield* settings.getSettings;
        const candidates = yield* projections.getLimitRecoveryCandidates({
          now,
          autoResume,
          snooze,
        });
        let acted = false;
        for (const thread of candidates) {
          const command = limitRecoveryCommand(thread, autoResume, nowMs, snooze);
          if (command === null) continue;
          acted = true;
          const onErr = Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
              threadId: thread.id,
              cause,
            }),
          );
          // Auto-arming limit recovery routes through OrchestratorV2 to bypass full thread-management validation.
          yield* command.type === "thread.metadata.update" && command.limitRecovery != null
            ? orchestrator
                .autoArmLimitRecovery({
                  commandId: command.commandId,
                  threadId: command.threadId,
                  limitRecovery: command.limitRecovery,
                })
                .pipe(onErr)
            : threads.dispatch(command).pipe(Effect.asVoid, onErr);
        }
        if (!acted)
          yield* due.record(
            readVersion,
            (yield* projections.getLimitRecoveryWakeAt(now)) ?? Infinity,
            nowMs,
          );
      },
    );

    yield* scheduler.register("usage-limit-recovery", sweep(), due.waitForWork);
  }),
);
