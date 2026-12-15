import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2RolloverKind,
  RunId,
} from "@t3tools/contracts";
import { type M, msg } from "gt-react";
import type { TimelineEntry } from "~/session-logic";
import type { MessagesTimelineRow } from "../MessagesTimeline.logic";

export function hasStrongRollbackTarget(providerThread: OrchestrationV2ProviderThread): boolean {
  return (
    providerThread.providerSessionId !== null ||
    providerThread.nativeThreadRef?.strength === "strong"
  );
}

export function deriveRollbackableProviderCores(
  projection: ThreadStructure,
  activeProviderThread: OrchestrationV2ProviderThread,
): { readonly coreIds: ReadonlySet<string>; readonly allowInitialRevert: boolean } {
  const coreIds = new Set<string>([activeProviderThread.id]);
  let earliestCore: OrchestrationV2ProviderThread | undefined;
  for (const candidate of projection.providerThreads) {
    if (
      candidate.ownerNodeId !== null ||
      candidate.providerInstanceId !== activeProviderThread.providerInstanceId
    ) {
      continue;
    }
    if (
      candidate.driver === activeProviderThread.driver &&
      candidate.nativeHistoryPrunedAt == null &&
      candidate.status !== "closed" &&
      hasStrongRollbackTarget(candidate)
    ) {
      coreIds.add(candidate.id);
    }
    if (
      candidate.firstRunOrdinal !== null &&
      (earliestCore === undefined ||
        candidate.firstRunOrdinal < (earliestCore.firstRunOrdinal ?? Infinity))
    ) {
      earliestCore = candidate;
    }
  }
  return {
    coreIds,
    allowInitialRevert: earliestCore === undefined || earliestCore.nativeHistoryPrunedAt == null,
  };
}

export function collectRolloverRuns(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): Map<RunId, OrchestrationV2RolloverKind> {
  const rolloverRuns = new Map<RunId, OrchestrationV2RolloverKind>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.message.runId !== null &&
      entry.message.rolloverKind !== undefined
    ) {
      rolloverRuns.set(entry.message.runId, entry.message.rolloverKind);
    }
  }
  return rolloverRuns;
}

export function buildRolloverTimelineRow(input: {
  readonly rolloverKind: OrchestrationV2RolloverKind | undefined;
  readonly runId: RunId;
  readonly entry: Extract<TimelineEntry, { kind: "message" }>;
  readonly isWorking: boolean;
  readonly unsettledRunId: RunId | null;
  readonly resolve: M;
}): Extract<MessagesTimelineRow, { kind: "context-compaction" }> | null {
  if (input.entry.message.role !== "user") return null;
  const pending = input.isWorking && input.runId === input.unsettledRunId;
  if (input.rolloverKind === "anchor") {
    return {
      kind: "context-compaction",
      id: `rollover-anchor:${input.runId}`,
      createdAt: input.entry.createdAt,
      label: pending
        ? input.resolve(msg("Rolling over session"))
        : input.resolve(msg("Session rolled over · context carried over")),
      tokenCounts: null,
      active: pending,
    };
  }
  if (input.rolloverKind === "summary_request" && pending) {
    return {
      kind: "context-compaction",
      id: `rollover-summary:${input.runId}`,
      createdAt: input.entry.createdAt,
      label: input.resolve(msg("Preparing session handoff")),
      tokenCounts: null,
      active: true,
    };
  }
  return null;
}
