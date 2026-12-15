import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  OrchestrationV2SetThreadPendingRolloverError,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { readContextPolicySync } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import {
  ROLLOVER_SUMMARY_REQUEST_PROMPT,
  buildRolloverAnchorPrompt,
  resolveNativeCompactionSummary,
} from "./ContextRolloverSummary.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { countCoreCompactions } from "./ThreadRetentionPlanner.ts";
import * as ThreadRetentionService from "./ThreadRetentionService.ts";

interface PendingRolloverTracker {
  readonly sourceProviderThreadId: ProviderThreadId;
  readonly heldRunId: RunId;
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

const findHeldQueuedRun = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  preferredId?: RunId,
): OrchestrationV2Run | undefined =>
  (preferredId ? runs.find((r) => r.id === preferredId) : undefined) ??
  runs
    .filter((r) => r.status === "queued" && r.queueHeld === true)
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))[0];

const isRolloverEligibleCore = (
  core:
    | {
        readonly nativeHistoryPrunedAt?: unknown;
        readonly status: string;
      }
    | undefined,
): core is NonNullable<typeof core> =>
  core !== undefined &&
  core.nativeHistoryPrunedAt == null &&
  core.status !== "archived" &&
  core.status !== "closed";

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number) {
  if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export interface ContextRolloverServiceShape {
  /** Executes the outbox `provider-thread.rollover` effect triggered on a formal user turn. */
  readonly executeRollover: (input: {
    readonly threadId: ThreadId;
    readonly sourceProviderThreadId: ProviderThreadId;
    readonly heldRunId: RunId;
  }) => Effect.Effect<void>;
  /** Advances rollover stages, arms pendingRollover on compaction, and triggers retention. */
  readonly handleRunTerminal: (threadId: ThreadId, run: OrchestrationV2Run) => Effect.Effect<void>;
  /** Manually arms or disarms pendingRollover on a thread's active provider core. */
  readonly setThreadPendingRollover: (input: {
    readonly threadId: ThreadId;
    readonly pendingRollover: boolean;
  }) => Effect.Effect<
    { readonly threadId: ThreadId; readonly pendingRollover: boolean },
    OrchestrationV2SetThreadPendingRolloverError
  >;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class ContextRolloverService extends Context.Reference<ContextRolloverServiceShape>(
  "t3/orchestration-v2/ContextRolloverService",
  {
    defaultValue: () => ({
      executeRollover: () => Effect.void,
      handleRunTerminal: () => Effect.void,
      setThreadPendingRollover: (input) =>
        Effect.succeed({ threadId: input.threadId, pendingRollover: input.pendingRollover }),
      start: () => Effect.void,
    }),
  },
) {}

export const layer = Layer.effect(
  ContextRolloverService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const retention = yield* ThreadRetentionService.ThreadRetentionService;
    const pendingByThread = new Map<ThreadId, PendingRolloverTracker>();

    const releaseAndResume = (
      threadId: ThreadId,
      runId: RunId,
      clearCoreId?: ProviderThreadId,
      restoreActive = false,
    ) => {
      pendingByThread.delete(threadId);
      return orchestrator
        .releaseHeldRolloverRun({
          threadId,
          runId,
          ...(clearCoreId
            ? {
                clearPendingRolloverOn: clearCoreId,
                ...(restoreActive ? { restoreActiveProviderThreadId: clearCoreId } : {}),
              }
            : {}),
          resumeNow: true,
        })
        .pipe(Effect.ignore);
    };

    const dispatchRolloverTurn = (input: {
      readonly threadId: ThreadId;
      readonly id: string;
      readonly text: string;
      readonly modelSelection: OrchestrationV2Run["modelSelection"];
      readonly freshContext: boolean;
      readonly rolloverKind: "summary_request" | "anchor";
    }) =>
      orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:${input.id}`),
          messageId: MessageId.make(input.id),
          threadId: input.threadId,
          text: input.text,
          attachments: [],
          modelSelection: input.modelSelection,
          freshContext: input.freshContext,
          rolloverKind: input.rolloverKind,
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(Effect.exit);

    const dispatchAnchorAndRelease = Effect.fn("ContextRolloverService.dispatchAnchorAndRelease")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly sourceProviderThreadId: ProviderThreadId;
        readonly heldRun: OrchestrationV2Run;
        readonly summary: string;
      }) {
        const { threadId, sourceProviderThreadId, heldRun, summary } = input;
        yield* orchestrator
          .updateProviderThreadRolloverState({
            threadId,
            providerThreadId: sourceProviderThreadId,
            pendingRollover: false,
          })
          .pipe(Effect.ignore);

        pendingByThread.set(threadId, { sourceProviderThreadId, heldRunId: heldRun.id });
        const dispatchExit = yield* dispatchRolloverTurn({
          threadId,
          id: `rollover-anchor:${heldRun.id}`,
          text: buildRolloverAnchorPrompt(summary),
          modelSelection: heldRun.modelSelection,
          freshContext: true,
          rolloverKind: "anchor",
        });

        if (Exit.isFailure(dispatchExit)) {
          yield* Effect.logWarning("rollover anchor dispatch failed; falling back to source core", {
            threadId,
            sourceProviderThreadId,
            heldRunId: heldRun.id,
            cause: dispatchExit.cause,
          });
          yield* releaseAndResume(threadId, heldRun.id, sourceProviderThreadId, true);
          return;
        }

        // Release held user run without immediate resume: Orchestrator drains it right after anchor.
        yield* orchestrator
          .releaseHeldRolloverRun({ threadId, runId: heldRun.id, resumeNow: false })
          .pipe(Effect.ignore);
      },
    );

    const executeRollover: ContextRolloverServiceShape["executeRollover"] = Effect.fn(
      "ContextRolloverService.executeRollover",
    )(function* (input) {
      const { threadId, sourceProviderThreadId, heldRunId } = input;
      const policy = readContextPolicySync(config.stateDir).rollover;
      const records = yield* projections
        .getThreadRecords(threadId, ["runs", "providerThreads", "turnItems"], {})
        .pipe(Effect.orElseSucceed(() => null));
      if (!records) return;

      const heldRun = records.runs.find((run) => run.id === heldRunId);
      if (!heldRun || heldRun.status !== "queued") return;

      const sourceCore = records.providerThreads.find((pt) => pt.id === sourceProviderThreadId);
      if (
        !policy.enabled ||
        !sourceCore ||
        records.thread.activeProviderThreadId !== sourceProviderThreadId
      ) {
        yield* releaseAndResume(threadId, heldRunId, sourceProviderThreadId);
        return;
      }

      const nativeSummary = resolveNativeCompactionSummary({
        providerThread: sourceCore,
        turnItems: records.turnItems,
        stateDir: config.stateDir,
      });
      if (nativeSummary !== null) {
        yield* dispatchAnchorAndRelease({
          threadId,
          sourceProviderThreadId,
          heldRun,
          summary: nativeSummary.summary,
        });
        return;
      }

      pendingByThread.set(threadId, { sourceProviderThreadId, heldRunId });
      const summaryExit = yield* dispatchRolloverTurn({
        threadId,
        id: `rollover-summary:${heldRunId}`,
        text: ROLLOVER_SUMMARY_REQUEST_PROMPT,
        modelSelection: heldRun.modelSelection,
        freshContext: false,
        rolloverKind: "summary_request",
      });
      if (Exit.isFailure(summaryExit)) {
        yield* Effect.logWarning(
          "rollover summary_request dispatch failed; resuming on source core",
          { threadId, sourceProviderThreadId, heldRunId, cause: summaryExit.cause },
        );
        yield* releaseAndResume(threadId, heldRunId, sourceProviderThreadId);
      }
    });

    const handleRunTerminal: ContextRolloverServiceShape["handleRunTerminal"] = Effect.fn(
      "ContextRolloverService.handleRunTerminal",
    )(function* (threadId, run) {
      if (run.rolloverKind === "summary_request") {
        const tracked = pendingByThread.get(threadId);
        const records = yield* projections
          .getThreadRecords(threadId, ["runs", "turnItems"], {})
          .pipe(Effect.orElseSucceed(() => null));
        if (!records) {
          pendingByThread.delete(threadId);
          return;
        }
        const heldRun = findHeldQueuedRun(records.runs, tracked?.heldRunId);
        const sourceProviderThreadId =
          tracked?.sourceProviderThreadId ??
          run.providerThreadId ??
          records.thread.activeProviderThreadId;
        if (!heldRun || !sourceProviderThreadId) {
          pendingByThread.delete(threadId);
          return;
        }
        const assistantText =
          run.status === "completed"
            ? records.turnItems
                .filter(
                  (
                    item,
                  ): item is Extract<
                    (typeof records.turnItems)[number],
                    { type: "assistant_message" }
                  > =>
                    item.type === "assistant_message" &&
                    item.runId === run.id &&
                    item.text.trim().length > 0,
                )
                .map((item) => item.text.trim())
                .join("\n\n")
                .trim()
            : "";
        if (!assistantText) {
          yield* releaseAndResume(threadId, heldRun.id, sourceProviderThreadId);
          return;
        }
        yield* dispatchAnchorAndRelease({
          threadId,
          sourceProviderThreadId,
          heldRun,
          summary: assistantText,
        });
        return;
      }

      if (run.rolloverKind === "anchor") {
        const tracked = pendingByThread.get(threadId);
        pendingByThread.delete(threadId);
        if (run.status !== "completed") {
          const records = yield* projections
            .getThreadRecords(threadId, ["runs", "providerThreads"], {})
            .pipe(Effect.orElseSucceed(() => null));
          const heldRunId =
            tracked?.heldRunId ??
            (records ? findHeldQueuedRun(records.runs)?.id : undefined) ??
            records?.runs.find((r) => r.status === "queued")?.id;
          const fallbackCoreId =
            tracked?.sourceProviderThreadId ??
            records?.providerThreads
              .filter(
                (pt) =>
                  pt.ownerNodeId === null &&
                  pt.firstRunOrdinal !== null &&
                  pt.id !== run.providerThreadId &&
                  pt.nativeHistoryPrunedAt == null &&
                  pt.status !== "closed",
              )
              .toSorted((a, b) => (b.lastRunOrdinal ?? 0) - (a.lastRunOrdinal ?? 0))[0]?.id;
          if (heldRunId) {
            yield* releaseAndResume(threadId, heldRunId, fallbackCoreId, Boolean(fallbackCoreId));
          }
        }
        return;
      }

      if (run.status !== "completed") return;
      const policy = readContextPolicySync(config.stateDir).rollover;
      if (!policy.enabled) return;

      const records = yield* projections
        .getThreadRecords(threadId, ["runs", "providerThreads", "turnItems"], {})
        .pipe(Effect.orElseSucceed(() => null));
      if (!records || records.thread.deletedAt !== null) return;

      const activeCore = records.providerThreads.find(
        (pt) => pt.id === records.thread.activeProviderThreadId,
      );
      if (
        isRolloverEligibleCore(activeCore) &&
        activeCore.driver !== "codex" &&
        activeCore.pendingRollover !== true
      ) {
        const compactions = countCoreCompactions({
          providerThreadId: activeCore.id,
          runs: records.runs,
          turnItems: records.turnItems,
        });
        if (compactions >= policy.afterCompactions) {
          yield* orchestrator
            .updateProviderThreadRolloverState({
              threadId,
              providerThreadId: activeCore.id,
              pendingRollover: true,
            })
            .pipe(Effect.ignore);
        }
      }

      yield* retention
        .reconcileThreadRetention(threadId, { readPolicy: readContextPolicySync })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("thread retention reconcile failed", { threadId, cause }),
          ),
          Effect.ignore,
        );
    });

    const start: ContextRolloverServiceShape["start"] = Effect.fn("ContextRolloverService.start")(
      function* () {
        const locks = new Map<ThreadId, Semaphore.Semaphore>();
        const seenTerminalRuns = new Map<RunId, string>();
        yield* forkParked(
          Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
            if (event.type !== "run.updated" || !TERMINAL_STATUSES.has(event.payload.status)) {
              return Effect.void;
            }
            if (seenTerminalRuns.get(event.payload.id) === event.payload.status) {
              return Effect.void;
            }
            setBounded(seenTerminalRuns, event.payload.id, event.payload.status, 512);
            let lock = locks.get(event.threadId);
            if (lock === undefined) {
              lock = Semaphore.makeUnsafe(1);
              setBounded(locks, event.threadId, lock, 256);
            }
            return Effect.forkChild(
              lock.withPermits(1)(
                handleRunTerminal(event.threadId, event.payload).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("context rollover run-terminal handler skipped", {
                      threadId: event.threadId,
                      runId: event.payload.id,
                      cause,
                    }),
                  ),
                ),
              ),
            ).pipe(Effect.asVoid);
          }),
        );
      },
    );

    const setThreadPendingRollover: ContextRolloverServiceShape["setThreadPendingRollover"] =
      Effect.fn("ContextRolloverService.setThreadPendingRollover")(function* (input) {
        const records = yield* projections
          .getThreadRecords(input.threadId, ["providerThreads"], {})
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2SetThreadPendingRolloverError({
                  threadId: input.threadId,
                  message: "Failed to load thread state for rollover",
                  cause,
                }),
            ),
          );
        if (records.thread.deletedAt !== null) {
          return yield* new OrchestrationV2SetThreadPendingRolloverError({
            threadId: input.threadId,
            message: "Cannot rollover a deleted thread",
          });
        }
        const activeCore = records.providerThreads.find(
          (pt) => pt.id === records.thread.activeProviderThreadId,
        );
        if (!isRolloverEligibleCore(activeCore)) {
          return yield* new OrchestrationV2SetThreadPendingRolloverError({
            threadId: input.threadId,
            message: "No active provider core available for rollover",
          });
        }
        yield* orchestrator
          .updateProviderThreadRolloverState({
            threadId: input.threadId,
            providerThreadId: activeCore.id,
            pendingRollover: input.pendingRollover,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2SetThreadPendingRolloverError({
                  threadId: input.threadId,
                  message: "Failed to update rollover state",
                  cause,
                }),
            ),
          );
        return { threadId: input.threadId, pendingRollover: input.pendingRollover };
      });

    return { executeRollover, handleRunTerminal, setThreadPendingRollover, start };
  }),
);
