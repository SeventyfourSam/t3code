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
import * as Effect from "effect/Effect";

import type { ContextRolloverPolicy } from "../auxModel/ContextPolicy.ts";
import type * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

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

export function prunableWorkItemTypes(keepPlanItems: boolean): ReadonlyArray<string> {
  return keepPlanItems
    ? PRUNABLE_ARCHIVED_WORK_ITEM_TYPES
    : [...PRUNABLE_ARCHIVED_WORK_ITEM_TYPES, "proposed_plan"];
}

export const resolveActiveProviderSupportsRollback = (
  adapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"],
  activeCore: Pick<OrchestrationV2ProviderThread, "driver" | "providerInstanceId"> | undefined,
): Effect.Effect<boolean> =>
  !activeCore || activeCore.driver === "antigravity"
    ? Effect.succeed(false)
    : adapters.get(activeCore.providerInstanceId).pipe(
        Effect.flatMap((adapter) => adapter.getCapabilities()),
        Effect.map(
          (caps) =>
            caps.checkpointing.providerCanRollbackConversation && caps.threads.canRollbackThread,
        ),
        Effect.orElseSucceed(() => false),
      );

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
    if (
      item.runId !== null
        ? validRunIds.has(item.runId)
        : item.providerThreadId === input.providerThreadId
    ) {
      count += 1;
    }
  }
  return count;
}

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
    input.checkpoints.flatMap((c) => (c.status !== "stale" && c.runId !== null ? [c.runId] : [])),
  );
  return input.runs
    .filter((run) => {
      if (
        run.status === "rolled_back" ||
        run.status === "cancelled" ||
        run.status === "queued" ||
        run.rolloverKind !== undefined
      ) {
        return false;
      }
      const message = messageById.get(run.userMessageId);
      if (
        !message ||
        message.createdBy !== "user" ||
        message.scheduledTaskId !== undefined ||
        message.rolloverKind !== undefined ||
        message.notification !== undefined ||
        isCompactionCommandMessage(message)
      ) {
        return false;
      }
      if (formalIntentRunIds.size > 0 && !formalIntentRunIds.has(run.id)) return false;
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
  readonly hotFormalRunIds: ReadonlyArray<RunId>;
  readonly hotZoneMinOrdinal: number | null;
  readonly protectedProviderThreadIds: ReadonlySet<ProviderThreadId>;
  readonly retiredCoresToDeleteNative: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly runIdsToPruneWorkItems: ReadonlyArray<RunId>;
}

export function planThreadRetention(input: {
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly activeProviderSupportsRollback: boolean;
  readonly policy: ContextRolloverPolicy;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  readonly protectedForkRunIds?: ReadonlySet<RunId>;
}): ThreadRetentionPlan {
  const { activeProviderThreadId, policy, providerThreads, runs } = input;
  const hotFormalRuns = input.activeProviderSupportsRollback
    ? listFormalRollbackableUserRuns(input).slice(0, policy.hotRollbackFormalTurns)
    : [];
  const hotFormalRunIds = hotFormalRuns.map((run) => run.id);
  const hotZoneMinOrdinal = hotFormalRuns.at(-1)?.ordinal ?? null;

  const protectedProviderThreadIds = new Set<ProviderThreadId>(
    activeProviderThreadId !== null ? [activeProviderThreadId] : [],
  );
  const rootCores = providerThreads.filter((pt) => pt.ownerNodeId === null);
  const retiredCoresNewestFirst = rootCores
    .filter((pt) => pt.id !== activeProviderThreadId && pt.firstRunOrdinal !== null)
    .toSorted(
      (a, b) =>
        (b.lastRunOrdinal ?? b.firstRunOrdinal ?? 0) - (a.lastRunOrdinal ?? a.firstRunOrdinal ?? 0),
    );

  if (input.activeProviderSupportsRollback && policy.maxRetainedRetiredCores > 0) {
    const coresCoveringHotTurns = new Set(
      hotFormalRuns.flatMap((run) =>
        run.providerThreadId && run.providerThreadId !== activeProviderThreadId
          ? [run.providerThreadId]
          : [],
      ),
    );
    let keptRetired = 0;
    for (const retired of retiredCoresNewestFirst) {
      if (keptRetired >= policy.maxRetainedRetiredCores) break;
      if (
        coresCoveringHotTurns.has(retired.id) ||
        (keptRetired === 0 && hotFormalRuns.length < policy.hotRollbackFormalTurns)
      ) {
        protectedProviderThreadIds.add(retired.id);
        keptRetired += 1;
      }
    }
  }

  const activeCore = rootCores.find((pt) => pt.id === activeProviderThreadId);
  const activeCoreConfirmed =
    activeCore !== undefined &&
    runs.some(
      (run) =>
        run.providerThreadId === activeCore.id &&
        run.status === "completed" &&
        run.rolloverKind !== "summary_request",
    );

  const protectedNativeIds = new Set(
    providerThreads.flatMap((pt) =>
      protectedProviderThreadIds.has(pt.id) && pt.nativeThreadRef?.nativeId
        ? [pt.nativeThreadRef.nativeId]
        : [],
    ),
  );
  const seenDeleteNativeIds = new Set<string>();
  const retiredCoresToDeleteNative = activeCoreConfirmed
    ? retiredCoresNewestFirst.filter((pt) => {
        const nativeId = pt.nativeThreadRef?.nativeId;
        if (
          !nativeId ||
          protectedProviderThreadIds.has(pt.id) ||
          pt.nativeHistoryPrunedAt != null ||
          protectedNativeIds.has(nativeId) ||
          seenDeleteNativeIds.has(nativeId)
        ) {
          return false;
        }
        seenDeleteNativeIds.add(nativeId);
        return true;
      })
    : [];

  const protectedForkRunIds = input.protectedForkRunIds ?? new Set<RunId>();
  let runIdsToPruneWorkItems: RunId[] = [];
  if (policy.pruneWorkItemsOutsideHotZone) {
    const runById = new Map(runs.map((run) => [run.id, run]));
    if (input.activeProviderSupportsRollback) {
      if (hotZoneMinOrdinal !== null) {
        let latestBoundaryOrdinal = 0;
        for (const item of input.turnItems) {
          if (item.type === "compaction" && item.status === "completed" && item.runId !== null) {
            latestBoundaryOrdinal = Math.max(
              latestBoundaryOrdinal,
              runById.get(item.runId)?.ordinal ?? 0,
            );
          }
        }
        for (const run of runs) {
          if (
            run.status === "completed" &&
            (run.rolloverKind === "anchor" || run.freshContext === true)
          ) {
            latestBoundaryOrdinal = Math.max(latestBoundaryOrdinal, run.ordinal);
          }
        }
        if (latestBoundaryOrdinal > 0) {
          runIdsToPruneWorkItems = runs
            .filter(
              (run) =>
                run.status === "completed" &&
                run.ordinal < hotZoneMinOrdinal &&
                run.ordinal <= latestBoundaryOrdinal &&
                !protectedForkRunIds.has(run.id),
            )
            .map((run) => run.id);
        }
      }
    } else {
      let activeCoreCompactionOrd = 0;
      if (activeProviderThreadId !== null) {
        for (const item of input.turnItems) {
          if (item.type !== "compaction" || item.status !== "completed" || item.runId === null)
            continue;
          const run = runById.get(item.runId);
          if (run?.providerThreadId === activeProviderThreadId) {
            activeCoreCompactionOrd = Math.max(activeCoreCompactionOrd, run.ordinal);
          }
        }
      }
      runIdsToPruneWorkItems = runs
        .filter(
          (run) =>
            run.status === "completed" &&
            !protectedForkRunIds.has(run.id) &&
            activeProviderThreadId !== null &&
            ((activeCoreConfirmed &&
              run.providerThreadId !== null &&
              run.providerThreadId !== activeProviderThreadId) ||
              (run.providerThreadId === activeProviderThreadId &&
                activeCoreCompactionOrd > 0 &&
                run.ordinal < activeCoreCompactionOrd)),
        )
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
