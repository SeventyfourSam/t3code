import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  isListedThreadLineage,
  resolveProjectProviderInstanceEnabled,
  type ContextCompactionAdvice,
  type ContextMetricThresholds,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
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

function toMetricThresholds(ctx: ContextThresholdsPolicy): ContextMetricThresholds {
  return {
    defaultLimitTokens: ctx.defaultLimitTokens,
    tokenWarn: ctx.tokenWarn,
    tokenDanger: ctx.tokenDanger,
    imageCountWarn: ctx.imageCountWarn,
    imageCountDanger: ctx.imageCountDanger,
    imageBytesWarn: ctx.imageBytesWarn,
    imageBytesDanger: ctx.imageBytesDanger,
    cacheWarn: ctx.cacheWarn,
    cacheDanger: ctx.cacheDanger,
    speedWarn: ctx.speedWarn,
    speedDanger: ctx.speedDanger,
    quotaWarn: ctx.quotaWarn,
    quotaDanger: ctx.quotaDanger,
  };
}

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

function resolveLatestCompletedRun(runs: GuardianRecords["runs"]) {
  const latest = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<GuardianRecords["runs"][number] | null>(
      (acc, run) => (acc === null || run.ordinal > acc.ordinal ? run : acc),
      null,
    );
  return latest?.status === "completed" && latest.completedAt !== null ? latest : null;
}

function isThreadIdleAndCompactable(
  records: GuardianRecords,
  nowMs: number,
): {
  readonly run: GuardianRecords["runs"][number];
  readonly providerThread: GuardianRecords["providerThreads"][number];
  readonly usedTokens: number;
  readonly isCompactRun: boolean;
} | null {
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
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;

  const latestRun = resolveLatestCompletedRun(runs);
  if (!latestRun || latestRun.rolloverKind !== undefined) return null;

  if (
    runs.some(
      (run) =>
        run.status === "queued" ||
        run.status === "running" ||
        run.status === "starting" ||
        run.status === "preparing",
    )
  ) {
    return null;
  }

  const userMsg = messages.find((m) => m.id === latestRun.userMessageId);
  const isCompactRun = userMsg !== undefined && /^\/compact(?:\s|$)/iu.test(userMsg.text.trim());

  if (
    runtimeRequests.some((req) => req.status === "pending") ||
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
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
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];

  const usedTokens = latestTurnUsage?.usedTokens ?? providerThread.contextUsage?.usedTokens ?? 0;

  return { run: latestRun, providerThread, usedTokens, isCompactRun };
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

/** Enforces the 300K limit, tracks active images, and runs semantic compaction evaluation. */
export const make = Effect.fn("ContextGuardianService.make")(function* (options?: {
  readonly evaluate?: ContextGuardianEvaluateFn;
  readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;

  const evaluateFn: ContextGuardianEvaluateFn =
    options?.evaluate ?? ((input) => evaluateCompactionContext(input));
  const readPolicy = options?.readPolicy ?? readContextPolicySync;

  // Per-thread last evaluation timestamp for cooldown enforcement.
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

  const dispatchAutoCompact = Effect.fn("ContextGuardianService.dispatchAutoCompact")(function* (
    threadId: ThreadId,
    runId: RunId,
    reasonTag: string,
  ) {
    yield* orchestrator.dispatch({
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
      if (!policy.context.evaluation.enabled) return false;

      const cooldownMs = policy.context.evaluation.cooldownMinutes * 60_000;
      const lastEval = lastEvaluatedAtMs.get(threadId) ?? 0;
      if (mode !== "long_idle" && nowMs - lastEval < cooldownMs) {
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

      // Re-verify the thread is still idle on the same run before acting.
      const freshRecords = yield* loadRecords(threadId);
      const freshNow = yield* DateTime.now;
      const freshNowMs = DateTime.toEpochMillis(freshNow);
      const freshNowIso = DateTime.formatIso(freshNow);
      const fresh = isThreadIdleAndCompactable(freshRecords, freshNowMs);
      if (!fresh || fresh.run.id !== runId || fresh.isCompactRun) return false;

      const minConf = policy.context.evaluation.minConfidenceAutoCompact;
      const shouldAutoCompact =
        evaluated.confidence >= minConf &&
        evaluated.decision === "auto_compact" &&
        ((mode === "immediate_images" && evaluated.imagesObsolete) ||
          (mode === "short_idle" &&
            evaluated.imagesObsolete &&
            (images.count >= policy.context.evaluation.shortIdleMinImages ||
              images.bytes >= policy.context.evaluation.shortIdleMinImageBytes)) ||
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

      const advice: ContextCompactionAdvice | null =
        evaluated.decision === "suggest_new_thread"
          ? {
              decision: "suggest_new_thread",
              reason: evaluated.reason,
              updatedAt: freshNowIso,
            }
          : evaluated.decision === "suggest_compact" || evaluated.decision === "auto_compact"
            ? {
                decision: "suggest_compact",
                reason: evaluated.reason,
                updatedAt: freshNowIso,
              }
            : null;

      yield* orchestrator
        .updateProviderThreadContextTelemetry({
          threadId,
          providerThreadId: fresh.providerThread.id,
          activeImageCount: images.count,
          activeImageBytes: images.bytes,
          effectiveLimitTokens: policy.context.defaultLimitTokens,
          metricThresholds: toMetricThresholds(policy.context),
          compactionAdvice: advice,
        })
        .pipe(Effect.ignore);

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

      // Always publish fresh active image telemetry & hot thresholds (clear advice after a /compact run).
      yield* orchestrator
        .updateProviderThreadContextTelemetry({
          threadId,
          providerThreadId: state.providerThread.id,
          activeImageCount: images.count,
          activeImageBytes: images.bytes,
          effectiveLimitTokens: policy.context.defaultLimitTokens,
          metricThresholds: toMetricThresholds(policy.context),
          ...(state.isCompactRun ? { compactionAdvice: null } : {}),
        })
        .pipe(Effect.ignore);

      if (state.isCompactRun) {
        lastEvaluatedAtMs.delete(threadId);
        return;
      }

      if (!COMPACT_CAPABLE_DRIVERS.has(state.providerThread.driver)) {
        return;
      }

      // Level 1: Unified hard ceiling (default 300K) across Claude, Antigravity ACP, etc.
      if (state.usedTokens >= policy.context.hardAutoCompactTokens) {
        yield* dispatchAutoCompact(threadId, completedRunId, "hard-limit");
        return;
      }

      // Level 2A: Super-heavy images — evaluate immediately without waiting for idle.
      if (
        images.count >= policy.context.evaluation.immediateMinImages ||
        images.bytes >= policy.context.evaluation.immediateMinImageBytes
      ) {
        const compacted = yield* runSemanticEvaluation({
          threadId,
          runId: completedRunId,
          mode: "immediate_images",
          policy,
          records,
          usedTokens: state.usedTokens,
          images,
          idleMinutes: 0,
          nowMs,
        });
        if (compacted) return;
      }

      // Level 2B: Short idle (default 5 min) evaluation when under token/image pressure.
      const shortIdleMs = policy.context.evaluation.shortIdleMinutes * 60_000;
      if (shortIdleMs > 0) {
        yield* Effect.sleep(Duration.millis(shortIdleMs));
        const afterShort = yield* loadRecords(threadId);
        const shortNowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const shortState = isThreadIdleAndCompactable(afterShort, shortNowMs);
        if (!shortState || shortState.run.id !== completedRunId || shortState.isCompactRun) return;
        const freshPolicy = readPolicy(config.stateDir);
        const shortImages = inspectActiveThreadImages({
          providerThread: shortState.providerThread,
          messages: afterShort.messages,
          turnItems: afterShort.turnItems,
          runs: afterShort.runs,
        });
        const underShortPressure =
          shortState.usedTokens >= freshPolicy.context.evaluation.shortIdleMinTokens ||
          shortImages.count >= freshPolicy.context.evaluation.shortIdleMinImages ||
          shortImages.bytes >= freshPolicy.context.evaluation.shortIdleMinImageBytes;
        if (underShortPressure) {
          const compacted = yield* runSemanticEvaluation({
            threadId,
            runId: completedRunId,
            mode: "short_idle",
            policy: freshPolicy,
            records: afterShort,
            usedTokens: shortState.usedTokens,
            images: shortImages,
            idleMinutes: freshPolicy.context.evaluation.shortIdleMinutes,
            nowMs: shortNowMs,
          });
          if (compacted) return;
        }
      }

      // Level 2C: Long idle (default 30 min) stage-completion evaluation.
      const latestPolicy = readPolicy(config.stateDir);
      const longIdleMs = latestPolicy.context.evaluation.longIdleMinutes * 60_000;
      const remainingLongMs = longIdleMs - shortIdleMs;
      if (remainingLongMs > 0) {
        yield* Effect.sleep(Duration.millis(remainingLongMs));
        const afterLong = yield* loadRecords(threadId);
        const longNowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const longState = isThreadIdleAndCompactable(afterLong, longNowMs);
        if (!longState || longState.run.id !== completedRunId || longState.isCompactRun) return;
        const longPolicy = readPolicy(config.stateDir);
        const longImages = inspectActiveThreadImages({
          providerThread: longState.providerThread,
          messages: afterLong.messages,
          turnItems: afterLong.turnItems,
          runs: afterLong.runs,
        });
        const underLongPressure =
          longState.usedTokens >= longPolicy.context.evaluation.longIdleMinTokens ||
          longImages.count >= longPolicy.context.evaluation.longIdleMinImages;
        if (underLongPressure) {
          yield* runSemanticEvaluation({
            threadId,
            runId: completedRunId,
            mode: "long_idle",
            policy: longPolicy,
            records: afterLong,
            usedTokens: longState.usedTokens,
            images: longImages,
            idleMinutes: longPolicy.context.evaluation.longIdleMinutes,
            nowMs: longNowMs,
          });
        }
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("context guardian skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("ContextGuardianService.start")(function* () {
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
  });

  return { start };
});
