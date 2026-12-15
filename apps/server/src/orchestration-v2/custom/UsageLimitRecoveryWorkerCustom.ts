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

const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const scheduler = yield* Scheduler.Scheduler;
    const due = yield* DueHint.make;

    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        affectsLimitRecovery(event) ? due.invalidate : Effect.void,
      ),
    );
    yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));

    const sweep = Effect.fn("UsageLimitRecoveryWorkerCustom.sweep", { attributes: routineSpan })(
      function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        if (yield* due.isIdle(nowMs)) return;
        const readVersion = yield* due.version;
        const preferences = yield* settings.getSettings;
        const candidates = yield* projections.getLimitRecoveryCandidates({
          now,
          autoResume: preferences.autoResumeLimitedThreads,
          snooze: preferences.snoozeLimitedThreads,
        });
        let acted = false;
        for (const thread of candidates) {
          const command = limitRecoveryCommand(
            thread,
            preferences.autoResumeLimitedThreads,
            nowMs,
            preferences.snoozeLimitedThreads,
          );
          if (command === null) continue;
          acted = true;
          const logFailure = Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
              threadId: thread.id,
              cause,
            }),
          );
          if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
            yield* orchestrator
              .autoArmLimitRecovery({
                commandId: command.commandId,
                threadId: command.threadId,
                limitRecovery: command.limitRecovery,
              })
              .pipe(logFailure);
          } else {
            yield* threads.dispatch(command).pipe(Effect.asVoid, logFailure);
          }
        }
        if (acted) return;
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
