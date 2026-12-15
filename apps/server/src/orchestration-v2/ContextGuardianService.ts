import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  isListedThreadLineage,
  resolveProjectProviderInstanceEnabled,
  type ContextCompactionAdvice,
  type ContextMetricThresholds,
  type OrchestrationV2ThreadProjection,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  readContextPolicySync,
  type ContextPolicyConfig,
  type ContextThresholdsPolicy,
} from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { inspectActiveThreadImages } from "./ActiveImageTracker.ts";
import {
  buildCompactionDigest,
  evaluateCompactionContext,
  type CompactionEvaluationResult,
} from "./ContextCompactionEvaluator.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const COMPACT_CAPABLE_DRIVERS = new Set(["claudeAgent", "antigravity", "codex", "opencode", "pi"]);
const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "starting", "preparing"]);

const toMetricThresholds = ({
  hardAutoCompactTokens: _hard,
  evaluation: _eval,
  ...thresholds
}: ContextThresholdsPolicy): ContextMetricThresholds => thresholds;

type GuardianRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

function isThreadIdleAndCompactable(records: GuardianRecords, nowMs: number) {
  const {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  } = records;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) ||
    !isListedThreadLineage(thread.lineage)
  ) {
    return null;
  }

  const latest = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<GuardianRecords["runs"][number] | null>(
      (acc, run) => (acc === null || run.ordinal > acc.ordinal ? run : acc),
      null,
    );
  const latestRun = latest?.status === "completed" && latest.completedAt !== null ? latest : null;
  if (
    !latestRun ||
    latestRun.rolloverKind !== undefined ||
    runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))
  ) {
    return null;
  }

  const userMsg = messages.find((m) => m.id === latestRun.userMessageId);
  const isCompactRun = userMsg !== undefined && /^\/compact(?:\s|$)/iu.test(userMsg.text.trim());
  if (
    runtimeRequests.some((req) => req.status === "pending") ||
    contextTransfers.some(
      (t) => t.type === "merge_back" && t.targetThreadId === thread.id && t.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter((i) => i.type !== "subagent" || i.origin !== "app_owned"),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  ) {
    return null;
  }

  const providerThread = providerThreads.find((pt) => pt.id === thread.activeProviderThreadId);
  if (
    !providerThread ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  ) {
    return null;
  }

  const latestTurnUsage = providerTurns
    .flatMap((turn) =>
      turn.providerThreadId === providerThread.id && turn.tokenUsage ? [turn.tokenUsage] : [],
    )
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  return {
    run: latestRun,
    providerThread,
    usedTokens: latestTurnUsage?.usedTokens ?? providerThread.contextUsage?.usedTokens ?? 0,
    isCompactRun,
  };
}

class ContextEvaluationFailedError extends Schema.TaggedError<ContextEvaluationFailedError>()(
  "ContextEvaluationFailedError",
  { cause: Schema.Unknown },
) {}

export interface ContextGuardianEvaluateFn {
  (input: {
    readonly stateDir: string | undefined;
    readonly digest: string;
  }): Promise<CompactionEvaluationResult | null>;
}

export const make = Effect.fn("ContextGuardianService.make")(function* (options?: {
  readonly evaluate?: ContextGuardianEvaluateFn;
  readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const evaluateFn = options?.evaluate ?? ((input) => evaluateCompactionContext(input));
  const readPolicy = options?.readPolicy ?? readContextPolicySync;
  const lastEvaluatedAtMs = new Map<ThreadId, number>();

  const loadRecords = (threadId: ThreadId) =>
    projections.getThreadRecords(
      threadId,
      [
        "runs",
        "messages",
        "providerThreads",
        "providerTurns",
        "runtimeRequests",
        "turnItems",
        "contextTransfers",
      ],
      {},
    );

  const publishTelemetry = (
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    images: ReturnType<typeof inspectActiveThreadImages>,
    policy: ContextPolicyConfig,
    compactionAdvice?: ContextCompactionAdvice | null,
  ) =>
    orchestrator
      .updateProviderThreadContextTelemetry({
        threadId,
        providerThreadId,
        activeImageCount: images.count,
        activeImageBytes: images.bytes,
        effectiveLimitTokens: policy.context.defaultLimitTokens,
        metricThresholds: toMetricThresholds(policy.context),
        ...(compactionAdvice !== undefined ? { compactionAdvice } : {}),
      })
      .pipe(Effect.ignore);

  const dispatchAutoCompact = (threadId: ThreadId, runId: RunId, reasonTag: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:context-guardian:${reasonTag}:${threadId}:${runId}`),
      messageId: MessageId.make(`context-guardian:${reasonTag}:${threadId}:${runId}`),
      threadId,
      text: IDLE_COMPACTION_TEXT,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "start_immediately" },
    });

  const runSemanticEvaluation = Effect.fn("ContextGuardianService.runSemanticEvaluation")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly mode: "immediate_images" | "short_idle" | "long_idle";
      readonly policy: ContextPolicyConfig;
      readonly records: GuardianRecords;
      readonly usedTokens: number;
      readonly images: ReturnType<typeof inspectActiveThreadImages>;
      readonly idleMinutes: number;
      readonly nowMs: number;
    }) {
      const { policy, threadId, runId, mode, usedTokens, images, idleMinutes, nowMs } = input;
      const evalCfg = policy.context.evaluation;
      if (!evalCfg.enabled) return false;
      if (
        mode !== "long_idle" &&
        nowMs - (lastEvaluatedAtMs.get(threadId) ?? 0) < evalCfg.cooldownMinutes * 60_000
      ) {
        return false;
      }

      const digest = buildCompactionDigest({
        usedTokens,
        limitTokens: policy.context.defaultLimitTokens,
        idleMinutes,
        images,
        runs: input.records.runs,
        messages: input.records.messages,
        turnItems: input.records.turnItems,
        nowMs,
      });
      const evaluated = yield* Effect.tryPromise({
        try: () => evaluateFn({ stateDir: config.stateDir, digest }),
        catch: (cause) => new ContextEvaluationFailedError({ cause }),
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("context guardian evaluation failed", { threadId, mode, cause }),
        ),
        Effect.orElseSucceed(() => null),
      );
      lastEvaluatedAtMs.set(threadId, nowMs);
      if (!evaluated) return false;

      const freshNow = yield* DateTime.now;
      const fresh = isThreadIdleAndCompactable(
        yield* loadRecords(threadId),
        DateTime.toEpochMillis(freshNow),
      );
      if (!fresh || fresh.run.id !== runId || fresh.isCompactRun) return false;

      const shouldAutoCompact =
        evaluated.confidence >= evalCfg.minConfidenceAutoCompact &&
        evaluated.decision === "auto_compact" &&
        ((mode === "immediate_images" && evaluated.imagesObsolete) ||
          (mode === "short_idle" &&
            evaluated.imagesObsolete &&
            (images.count >= evalCfg.shortIdleMinImages ||
              images.bytes >= evalCfg.shortIdleMinImageBytes)) ||
          (mode === "long_idle" && evaluated.stageCompleted));

      if (shouldAutoCompact) {
        yield* orchestrator
          .updateProviderThreadContextTelemetry({
            threadId,
            providerThreadId: fresh.providerThread.id,
            compactionAdvice: null,
          })
          .pipe(Effect.ignore);
        yield* dispatchAutoCompact(threadId, runId, mode);
        return true;
      }

      const adviceDecision =
        evaluated.decision === "suggest_new_thread"
          ? ("suggest_new_thread" as const)
          : evaluated.decision === "suggest_compact" || evaluated.decision === "auto_compact"
            ? ("suggest_compact" as const)
            : null;
      yield* publishTelemetry(
        threadId,
        fresh.providerThread.id,
        images,
        policy,
        adviceDecision
          ? {
              decision: adviceDecision,
              reason: evaluated.reason,
              updatedAt: DateTime.formatIso(freshNow),
            }
          : null,
      );
      return false;
    },
  );

  const guardThreadAfterRun = Effect.fn("ContextGuardianService.guardThreadAfterRun")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      const currentSettings = yield* settings.getSettings;
      const records = yield* loadRecords(threadId);
      if (
        !resolveProjectProviderInstanceEnabled(
          currentSettings,
          records.thread.projectId,
          records.thread.providerInstanceId,
        )
      ) {
        return;
      }

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const state = isThreadIdleAndCompactable(records, nowMs);
      if (!state || state.run.id !== completedRunId) return;

      const policy = readPolicy(config.stateDir);
      const images = inspectActiveThreadImages({
        providerThread: state.providerThread,
        messages: records.messages,
        turnItems: records.turnItems,
        runs: records.runs,
      });
      yield* publishTelemetry(
        threadId,
        state.providerThread.id,
        images,
        policy,
        state.isCompactRun ? null : undefined,
      );
      if (state.isCompactRun) {
        lastEvaluatedAtMs.delete(threadId);
        return;
      }
      if (!COMPACT_CAPABLE_DRIVERS.has(state.providerThread.driver)) return;

      if (state.usedTokens >= policy.context.hardAutoCompactTokens) {
        yield* dispatchAutoCompact(threadId, completedRunId, "hard-limit");
        return;
      }

      if (
        images.count >= policy.context.evaluation.immediateMinImages ||
        images.bytes >= policy.context.evaluation.immediateMinImageBytes
      ) {
        if (
          yield* runSemanticEvaluation({
            threadId,
            runId: completedRunId,
            mode: "immediate_images",
            policy,
            records,
            usedTokens: state.usedTokens,
            images,
            idleMinutes: 0,
            nowMs,
          })
        ) {
          return;
        }
      }

      const evaluateAfterIdleWait = Effect.fn("ContextGuardianService.evaluateAfterIdleWait")(
        function* (
          waitMs: number,
          mode: "short_idle" | "long_idle",
          shouldEvaluate: (
            usedTokens: number,
            activeImages: ReturnType<typeof inspectActiveThreadImages>,
            p: ContextPolicyConfig,
          ) => boolean,
          idleMinutesOf: (p: ContextPolicyConfig) => number,
        ) {
          if (waitMs <= 0) return false;
          yield* Effect.sleep(Duration.millis(waitMs));
          const after = yield* loadRecords(threadId);
          const afterNowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const afterState = isThreadIdleAndCompactable(after, afterNowMs);
          if (!afterState || afterState.run.id !== completedRunId || afterState.isCompactRun) {
            return true;
          }
          const freshPolicy = readPolicy(config.stateDir);
          const afterImages = inspectActiveThreadImages({
            providerThread: afterState.providerThread,
            messages: after.messages,
            turnItems: after.turnItems,
            runs: after.runs,
          });
          if (!shouldEvaluate(afterState.usedTokens, afterImages, freshPolicy)) return false;
          return yield* runSemanticEvaluation({
            threadId,
            runId: completedRunId,
            mode,
            policy: freshPolicy,
            records: after,
            usedTokens: afterState.usedTokens,
            images: afterImages,
            idleMinutes: idleMinutesOf(freshPolicy),
            nowMs: afterNowMs,
          });
        },
      );

      const shortIdleMs = policy.context.evaluation.shortIdleMinutes * 60_000;
      const stopped = yield* evaluateAfterIdleWait(
        shortIdleMs,
        "short_idle",
        (usedTokens, activeImages, p) =>
          usedTokens >= p.context.evaluation.shortIdleMinTokens ||
          activeImages.count >= p.context.evaluation.shortIdleMinImages ||
          activeImages.bytes >= p.context.evaluation.shortIdleMinImageBytes,
        (p) => p.context.evaluation.shortIdleMinutes,
      );
      if (stopped) return;

      const latestPolicy = readPolicy(config.stateDir);
      yield* evaluateAfterIdleWait(
        latestPolicy.context.evaluation.longIdleMinutes * 60_000 - shortIdleMs,
        "long_idle",
        (usedTokens, activeImages, p) =>
          usedTokens >= p.context.evaluation.longIdleMinTokens ||
          activeImages.count >= p.context.evaluation.longIdleMinImages,
        (p) => p.context.evaluation.longIdleMinutes,
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("context guardian skipped", { threadId, cause })),
      ),
  );

  return {
    start: Effect.fn("ContextGuardianService.start")(function* () {
      const timers = yield* FiberMap.make<ThreadId>();
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          event.type === "run.updated" && event.payload.status === "completed"
            ? FiberMap.run(
                timers,
                event.threadId,
                guardThreadAfterRun(event.threadId, event.payload.id),
              )
            : Effect.void,
        ),
      );
    }),
  };
});
