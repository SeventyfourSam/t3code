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

import { readContextPolicySync, type ContextPolicyConfig } from "../auxModel/ContextPolicy.ts";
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
  readonly stage: "awaiting_summary" | "awaiting_anchor";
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

const makeLayer = (options?: {
  readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig;
  readonly claudeHome?: string | undefined;
}) =>
  Layer.effect(
    ContextRolloverService,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const retention = yield* ThreadRetentionService.ThreadRetentionService;
      const readPolicy = options?.readPolicy ?? readContextPolicySync;

      const pendingByThread = new Map<ThreadId, PendingRolloverTracker>();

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

          const anchorId = `rollover-anchor:${heldRun.id}`;
          pendingByThread.set(threadId, {
            sourceProviderThreadId,
            heldRunId: heldRun.id,
            stage: "awaiting_anchor",
          });

          const dispatchExit = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`server:${anchorId}`),
              messageId: MessageId.make(anchorId),
              threadId,
              text: buildRolloverAnchorPrompt(summary),
              attachments: [],
              modelSelection: heldRun.modelSelection,
              freshContext: true,
              rolloverKind: "anchor",
              createdBy: "agent",
              creationSource: "server",
              dispatchMode: { type: "start_immediately" },
            })
            .pipe(Effect.exit);

          if (Exit.isFailure(dispatchExit)) {
            pendingByThread.delete(threadId);
            yield* Effect.logWarning(
              "rollover anchor dispatch failed; falling back to source core",
              {
                threadId,
                sourceProviderThreadId,
                heldRunId: heldRun.id,
                cause: dispatchExit.cause,
              },
            );
            yield* orchestrator
              .releaseHeldRolloverRun({
                threadId,
                runId: heldRun.id,
                clearPendingRolloverOn: sourceProviderThreadId,
                restoreActiveProviderThreadId: sourceProviderThreadId,
                resumeNow: true,
              })
              .pipe(Effect.ignore);
            return;
          }

          // Release the held user run without resuming immediately: the anchor run is active now, so
          // Orchestrator's built-in queue drain starts the user run on the new core right after anchor.
          yield* orchestrator
            .releaseHeldRolloverRun({
              threadId,
              runId: heldRun.id,
              resumeNow: false,
            })
            .pipe(Effect.ignore);
        },
      );

      const executeRollover: ContextRolloverServiceShape["executeRollover"] = Effect.fn(
        "ContextRolloverService.executeRollover",
      )(function* (input) {
        const { threadId, sourceProviderThreadId, heldRunId } = input;
        const policy = readPolicy(config.stateDir).rollover;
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
          yield* orchestrator
            .releaseHeldRolloverRun({
              threadId,
              runId: heldRunId,
              clearPendingRolloverOn: sourceProviderThreadId,
              resumeNow: true,
            })
            .pipe(Effect.ignore);
          return;
        }

        const nativeSummary = resolveNativeCompactionSummary({
          providerThread: sourceCore,
          turnItems: records.turnItems,
          stateDir: config.stateDir,
          claudeHome: options?.claudeHome,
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

        // Providers without a plaintext compaction summary (e.g. Codex) ask the current session's
        // own model directly for a handoff summary — never switching to an auxiliary model.
        const summaryId = `rollover-summary:${heldRunId}`;
        pendingByThread.set(threadId, {
          sourceProviderThreadId,
          heldRunId,
          stage: "awaiting_summary",
        });

        const summaryExit = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:${summaryId}`),
            messageId: MessageId.make(summaryId),
            threadId,
            text: ROLLOVER_SUMMARY_REQUEST_PROMPT,
            attachments: [],
            modelSelection: heldRun.modelSelection,
            freshContext: false,
            rolloverKind: "summary_request",
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.exit);

        if (Exit.isFailure(summaryExit)) {
          pendingByThread.delete(threadId);
          yield* Effect.logWarning(
            "rollover summary_request dispatch failed; resuming on source core",
            {
              threadId,
              sourceProviderThreadId,
              heldRunId,
              cause: summaryExit.cause,
            },
          );
          yield* orchestrator
            .releaseHeldRolloverRun({
              threadId,
              runId: heldRunId,
              clearPendingRolloverOn: sourceProviderThreadId,
              resumeNow: true,
            })
            .pipe(Effect.ignore);
        }
      });

      const handleRunTerminal: ContextRolloverServiceShape["handleRunTerminal"] = Effect.fn(
        "ContextRolloverService.handleRunTerminal",
      )(function* (threadId, run) {
        // 1. Two-stage Codex/fallback summary turn finished -> extract verbatim assistant reply and anchor.
        if (run.rolloverKind === "summary_request") {
          const tracked = pendingByThread.get(threadId);
          const records = yield* projections
            .getThreadRecords(threadId, ["runs", "messages", "providerThreads", "turnItems"], {})
            .pipe(Effect.orElseSucceed(() => null));
          if (!records) {
            pendingByThread.delete(threadId);
            return;
          }
          const heldRun =
            (tracked ? records.runs.find((r) => r.id === tracked.heldRunId) : undefined) ??
            records.runs
              .filter((r) => r.status === "queued" && r.queueHeld === true)
              .toSorted(
                (a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal),
              )[0];
          const sourceProviderThreadId =
            tracked?.sourceProviderThreadId ??
            run.providerThreadId ??
            records.thread.activeProviderThreadId;

          if (!heldRun || !sourceProviderThreadId) {
            pendingByThread.delete(threadId);
            return;
          }

          if (run.status !== "completed") {
            pendingByThread.delete(threadId);
            yield* orchestrator
              .releaseHeldRolloverRun({
                threadId,
                runId: heldRun.id,
                clearPendingRolloverOn: sourceProviderThreadId,
                resumeNow: true,
              })
              .pipe(Effect.ignore);
            return;
          }

          const assistantText = records.turnItems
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
            .trim();

          if (assistantText.length === 0) {
            pendingByThread.delete(threadId);
            yield* orchestrator
              .releaseHeldRolloverRun({
                threadId,
                runId: heldRun.id,
                clearPendingRolloverOn: sourceProviderThreadId,
                resumeNow: true,
              })
              .pipe(Effect.ignore);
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

        // 2. Anchor turn finished -> on failure, restore old core cleanly; on success, queue runs M2.
        if (run.rolloverKind === "anchor") {
          const tracked = pendingByThread.get(threadId);
          pendingByThread.delete(threadId);
          if (run.status !== "completed") {
            const records = yield* projections
              .getThreadRecords(threadId, ["runs", "providerThreads"], {})
              .pipe(Effect.orElseSucceed(() => null));
            const heldRunId =
              tracked?.heldRunId ??
              records?.runs
                .filter((r) => r.status === "queued" && r.queueHeld === true)
                .toSorted(
                  (a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal),
                )[0]?.id ??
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
              yield* orchestrator
                .releaseHeldRolloverRun({
                  threadId,
                  runId: heldRunId,
                  ...(fallbackCoreId
                    ? {
                        clearPendingRolloverOn: fallbackCoreId,
                        restoreActiveProviderThreadId: fallbackCoreId,
                      }
                    : {}),
                  resumeNow: true,
                })
                .pipe(Effect.ignore);
            }
          }
          return;
        }

        if (run.status !== "completed") return;

        // 3. Normal completed run (including /compact): arm pendingRollover if compaction threshold met,
        // then run hot-zone retention pruning asynchronously.
        const policy = readPolicy(config.stateDir).rollover;
        if (!policy.enabled) return;

        const records = yield* projections
          .getThreadRecords(threadId, ["runs", "providerThreads", "turnItems"], {})
          .pipe(Effect.orElseSucceed(() => null));
        if (!records || records.thread.deletedAt !== null) return;

        const activeCore = records.providerThreads.find(
          (pt) => pt.id === records.thread.activeProviderThreadId,
        );
        // Codex uses encrypted compaction (requiring a 2-stage LLM summary + anchor turn),
        // so rollover for Codex is opt-in via manual trigger instead of auto-arming on compaction.
        if (
          activeCore &&
          activeCore.driver !== "codex" &&
          activeCore.pendingRollover !== true &&
          activeCore.nativeHistoryPrunedAt == null &&
          activeCore.status !== "archived" &&
          activeCore.status !== "closed"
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

        yield* retention.reconcileThreadRetention(threadId, { readPolicy }).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("thread retention reconcile failed", { threadId, cause }),
          ),
          Effect.ignore,
        );
      });

      const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
      const MAX_SEEN_TERMINAL_RUNS = 512;
      const start: ContextRolloverServiceShape["start"] = Effect.fn("ContextRolloverService.start")(
        function* () {
          // Serialize per-thread terminal work without interrupting in-flight rollovers or pruning.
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
              if (seenTerminalRuns.size >= MAX_SEEN_TERMINAL_RUNS) {
                const oldest = seenTerminalRuns.keys().next().value;
                if (oldest !== undefined) seenTerminalRuns.delete(oldest);
              }
              seenTerminalRuns.set(event.payload.id, event.payload.status);
              let lock = locks.get(event.threadId);
              if (lock === undefined) {
                lock = Semaphore.makeUnsafe(1);
                if (locks.size >= 256) {
                  const oldestThread = locks.keys().next().value;
                  if (oldestThread !== undefined) locks.delete(oldestThread);
                }
                locks.set(event.threadId, lock);
              }
              const threadLock = lock;
              return Effect.forkChild(
                threadLock.withPermits(1)(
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
          if (
            !activeCore ||
            activeCore.nativeHistoryPrunedAt != null ||
            activeCore.status === "archived" ||
            activeCore.status === "closed"
          ) {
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
          return {
            threadId: input.threadId,
            pendingRollover: input.pendingRollover,
          };
        });

      return {
        executeRollover,
        handleRunTerminal,
        setThreadPendingRollover,
        start,
      };
    }),
  );

export const layer = makeLayer();
