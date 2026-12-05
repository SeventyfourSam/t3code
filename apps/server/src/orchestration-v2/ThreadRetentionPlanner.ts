import {
  isCompactionCommandMessage,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type RunId,
} from "@t3tools/contracts";

import type { ContextRolloverPolicy } from "../auxModel/ContextPolicy.ts";

/** Non-conversation work items stripped from archived epochs while keeping full Q&A readable. */
const PRUNABLE_ARCHIVED_WORK_ITEM_TYPES = [
  "dynamic_tool",
  "command_execution",
  "reasoning",
  "file_change",
  "file_search",
  "web_search",
  "todo_list",
  "subagent",
] as const;

const PRUNABLE_PLAN_ITEM_TYPES = ["proposed_plan"] as const;

export function prunableWorkItemTypes(keepPlanItems: boolean): ReadonlyArray<string> {
  return keepPlanItems
    ? PRUNABLE_ARCHIVED_WORK_ITEM_TYPES
    : [...PRUNABLE_ARCHIVED_WORK_ITEM_TYPES, ...PRUNABLE_PLAN_ITEM_TYPES];
}

/** Counts completed compaction items belonging to non-rolled-back runs of a provider thread. */
export function countCoreCompactions(input: {
  readonly providerThreadId: ProviderThreadId;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId" | "status">>;
  readonly turnItems: ReadonlyArray<
    Pick<OrchestrationV2TurnItem, "type" | "status" | "runId" | "providerThreadId">
  >;
}): number {
  const validRunIds = new Set(
    input.runs
      .filter(
        (run) =>
          run.providerThreadId === input.providerThreadId &&
          run.status !== "rolled_back" &&
          run.status !== "cancelled",
      )
      .map((run) => run.id),
  );
  let count = 0;
  for (const item of input.turnItems) {
    if (item.type !== "compaction" || item.status !== "completed") continue;
    if (item.runId !== null) {
      if (validRunIds.has(item.runId)) count += 1;
    } else if (item.providerThreadId === input.providerThreadId) {
      count += 1;
    }
  }
  return count;
}

/**
 * Identifies formal rollbackable user turns (excluding mid-turn steers, `/compact`, internal
 * rollover plumbing turns, scheduled tasks, and rolled-back runs). Ordered newest first.
 */
export function listFormalRollbackableUserRuns(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
}): ReadonlyArray<OrchestrationV2Run> {
  const messageById = new Map(input.messages.map((message) => [message.id, message]));
  const formalIntentRunIds = new Set<RunId>();
  for (const item of input.turnItems) {
    if (
      item.type === "user_message" &&
      item.runId !== null &&
      item.createdBy === "user" &&
      item.rolloverKind === undefined &&
      item.scheduledTaskId === undefined &&
      (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn")
    ) {
      formalIntentRunIds.add(item.runId);
    }
  }

  const nonStaleCheckpointRunIds = new Set(
    input.checkpoints
      .filter((checkpoint) => checkpoint.status !== "stale" && checkpoint.runId !== null)
      .map((checkpoint) => checkpoint.runId!),
  );

  return input.runs
    .filter((run) => {
      if (run.status === "rolled_back" || run.status === "cancelled" || run.status === "queued") {
        return false;
      }
      if (run.rolloverKind !== undefined) return false;
      const message = messageById.get(run.userMessageId);
      if (message === undefined) return false;
      if (message.createdBy !== "user" || message.scheduledTaskId !== undefined) return false;
      if (message.rolloverKind !== undefined || message.notification !== undefined) return false;
      if (isCompactionCommandMessage(message)) return false;
      // When turnItems are present, confirm the run started as a formal turn rather than a steer.
      if (formalIntentRunIds.size > 0 && !formalIntentRunIds.has(run.id)) return false;
      // Completed runs with a checkpoint or currently active runs count toward the rollback window.
      return (
        run.status !== "completed" ||
        nonStaleCheckpointRunIds.size === 0 ||
        nonStaleCheckpointRunIds.has(run.id) ||
        run.checkpointId !== null
      );
    })
    .toSorted((a, b) => b.ordinal - a.ordinal);
}

export interface ThreadRetentionPlan {
  /** Newest formal user runs kept in the hot zone (length <= hotRollbackFormalTurns). */
  readonly hotFormalRunIds: ReadonlyArray<RunId>;
  /** Oldest ordinal protected in the hot zone (all runs >= this ordinal stay untouched). */
  readonly hotZoneMinOrdinal: number | null;
  /** Provider threads kept intact (active core + retired cores needed for hot rollback). */
  readonly protectedProviderThreadIds: ReadonlySet<ProviderThreadId>;
  /** Retired provider threads whose native session files can be safely deleted now. */
  readonly retiredCoresToDeleteNative: ReadonlyArray<OrchestrationV2ProviderThread>;
  /** Completed runs strictly outside the hot zone whose work items can be pruned in SQLite. */
  readonly runIdsToPruneWorkItems: ReadonlyArray<RunId>;
}

/** Separates the hot rollback zone from archived read-only epochs across providers. */
export function planThreadRetention(input: {
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly activeProviderSupportsRollback: boolean;
  readonly policy: ContextRolloverPolicy;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  /** Run IDs currently referenced by a fork that has not yet completed its handoff. */
  readonly protectedForkRunIds?: ReadonlySet<RunId>;
}): ThreadRetentionPlan {
  const { activeProviderThreadId, policy, providerThreads, runs } = input;
  const formalRunsNewestFirst = listFormalRollbackableUserRuns({
    runs,
    messages: input.messages,
    turnItems: input.turnItems,
    checkpoints: input.checkpoints,
  });

  const hotFormalRuns = input.activeProviderSupportsRollback
    ? formalRunsNewestFirst.slice(0, policy.hotRollbackFormalTurns)
    : [];
  const hotFormalRunIds = hotFormalRuns.map((run) => run.id);
  const hotZoneMinOrdinal =
    hotFormalRuns.length > 0 ? hotFormalRuns[hotFormalRuns.length - 1]!.ordinal : null;

  const protectedProviderThreadIds = new Set<ProviderThreadId>();
  if (activeProviderThreadId !== null) {
    protectedProviderThreadIds.add(activeProviderThreadId);
  }

  // Only root conversation cores (not subagent cores) participate in rollover retention.
  const rootCores = providerThreads.filter((pt) => pt.ownerNodeId === null);
  const retiredCoresNewestFirst = rootCores
    .filter((pt) => pt.id !== activeProviderThreadId && pt.firstRunOrdinal !== null)
    .toSorted(
      (a, b) =>
        (b.lastRunOrdinal ?? b.firstRunOrdinal ?? 0) - (a.lastRunOrdinal ?? a.firstRunOrdinal ?? 0),
    );

  if (input.activeProviderSupportsRollback && policy.maxRetainedRetiredCores > 0) {
    const coresCoveringHotTurns = new Set<ProviderThreadId>();
    for (const run of hotFormalRuns) {
      if (run.providerThreadId !== null && run.providerThreadId !== activeProviderThreadId) {
        coresCoveringHotTurns.add(run.providerThreadId);
      }
    }
    // Always protect retired cores that cover the latest N formal turns (and at least 1 retired
    // core if any exists while the active core has fewer than N formal turns), capped by policy.
    let keptRetired = 0;
    for (const retired of retiredCoresNewestFirst) {
      if (keptRetired >= policy.maxRetainedRetiredCores) break;
      const neededForHotTurns =
        coresCoveringHotTurns.has(retired.id) ||
        (keptRetired === 0 && hotFormalRuns.length < policy.hotRollbackFormalTurns);
      if (neededForHotTurns) {
        protectedProviderThreadIds.add(retired.id);
        keptRetired += 1;
      }
    }
  }

  const activeCore = rootCores.find((pt) => pt.id === activeProviderThreadId);
  // Never prune retired cores until the active core has at least one completed run (proving
  // rollover succeeded cleanly).
  const activeCoreConfirmed =
    activeCore !== undefined &&
    runs.some(
      (run) =>
        run.providerThreadId === activeCore.id &&
        run.status === "completed" &&
        run.rolloverKind !== "summary_request",
    );

  // Never delete a native session directory shared with any active or hot-protected core.
  const protectedNativeIds = new Set<string>();
  for (const pt of providerThreads) {
    const nativeId = pt.nativeThreadRef?.nativeId;
    if (protectedProviderThreadIds.has(pt.id) && nativeId) {
      protectedNativeIds.add(nativeId);
    }
  }
  const seenDeleteNativeIds = new Set<string>();
  const retiredCoresToDeleteNative = activeCoreConfirmed
    ? retiredCoresNewestFirst.filter((pt) => {
        if (protectedProviderThreadIds.has(pt.id)) return false;
        if (pt.nativeHistoryPrunedAt != null) return false;
        const nativeId = pt.nativeThreadRef?.nativeId;
        if (!nativeId || protectedNativeIds.has(nativeId)) return false;
        if (seenDeleteNativeIds.has(nativeId)) return false;
        seenDeleteNativeIds.add(nativeId);
        return true;
      })
    : [];

  // Rollbackable providers retain the latest hot-zone turns' work logs; non-rollbackable
  // providers prune retired cores once confirmed and keep only the active core's post-compaction segment.
  const protectedForkRunIds = input.protectedForkRunIds ?? new Set<RunId>();
  let runIdsToPruneWorkItems: RunId[] = [];
  if (policy.pruneWorkItemsOutsideHotZone) {
    if (input.activeProviderSupportsRollback) {
      if (hotZoneMinOrdinal !== null) {
        const runOrdinalById = new Map(runs.map((run) => [run.id, run.ordinal]));
        let latestBoundaryOrdinal = 0;
        for (const item of input.turnItems) {
          if (item.type === "compaction" && item.status === "completed" && item.runId !== null) {
            const ord = runOrdinalById.get(item.runId) ?? 0;
            if (ord > latestBoundaryOrdinal) latestBoundaryOrdinal = ord;
          }
        }
        for (const run of runs) {
          if (
            run.status === "completed" &&
            (run.rolloverKind === "anchor" || run.freshContext === true) &&
            run.ordinal > latestBoundaryOrdinal
          ) {
            latestBoundaryOrdinal = run.ordinal;
          }
        }
        if (latestBoundaryOrdinal > 0) {
          runIdsToPruneWorkItems = runs
            .filter((run) => {
              if (run.status !== "completed") return false;
              if (run.ordinal >= hotZoneMinOrdinal) return false;
              if (run.ordinal > latestBoundaryOrdinal) return false;
              if (protectedForkRunIds.has(run.id)) return false;
              return true;
            })
            .map((run) => run.id);
        }
      }
    } else {
      const runById = new Map(runs.map((run) => [run.id, run]));
      let activeCoreLatestCompactionOrdinal = 0;
      if (activeProviderThreadId !== null) {
        for (const item of input.turnItems) {
          if (item.type !== "compaction" || item.status !== "completed" || item.runId === null) {
            continue;
          }
          const run = runById.get(item.runId);
          if (
            run &&
            run.providerThreadId === activeProviderThreadId &&
            run.ordinal > activeCoreLatestCompactionOrdinal
          ) {
            activeCoreLatestCompactionOrdinal = run.ordinal;
          }
        }
      }
      runIdsToPruneWorkItems = runs
        .filter((run) => {
          if (run.status !== "completed") return false;
          if (protectedForkRunIds.has(run.id)) return false;
          if (
            activeCoreConfirmed &&
            activeProviderThreadId !== null &&
            run.providerThreadId !== null &&
            run.providerThreadId !== activeProviderThreadId
          ) {
            return true;
          }
          if (
            activeProviderThreadId !== null &&
            run.providerThreadId === activeProviderThreadId &&
            activeCoreLatestCompactionOrdinal > 0 &&
            run.ordinal < activeCoreLatestCompactionOrdinal
          ) {
            return true;
          }
          return false;
        })
        .map((run) => run.id);
    }
  }

  return {
    hotFormalRunIds,
    hotZoneMinOrdinal,
    protectedProviderThreadIds,
    retiredCoresToDeleteNative,
    runIdsToPruneWorkItems,
  };
}
