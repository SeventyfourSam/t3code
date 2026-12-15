/**
 * Pure helpers for multi-core session rollover timeline markers and cross-core rollback eligibility.
 * Consumed by `ChatView.logic.ts` (rollback target filtering) and `MessagesTimeline.logic.ts`
 * (synthesizing handoff/rollover compaction rows).
 */
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2RolloverKind,
  RunId,
} from "@t3tools/contracts";
import { type M, msg } from "gt-react";
import type { TimelineEntry } from "~/session-logic";
import type { MessagesTimelineRow } from "../MessagesTimeline.logic";

export const hasStrongRollbackTarget = (pt: OrchestrationV2ProviderThread): boolean =>
  pt.providerSessionId !== null || pt.nativeThreadRef?.strength === "strong";

// Allows rolling back into any unpruned, non-closed root core of the same driver/instance that
// carries a strong native handle; `allowInitialRevert` is disabled once the earliest core is pruned.
export function deriveRollbackableProviderCores(
  projection: ThreadStructure,
  active: OrchestrationV2ProviderThread,
): { readonly coreIds: ReadonlySet<string>; readonly allowInitialRevert: boolean } {
  const coreIds = new Set<string>([active.id]);
  let earliest: OrchestrationV2ProviderThread | undefined;
  for (const c of projection.providerThreads) {
    if (c.ownerNodeId !== null || c.providerInstanceId !== active.providerInstanceId) continue;
    if (
      c.driver === active.driver &&
      c.nativeHistoryPrunedAt == null &&
      c.status !== "closed" &&
      hasStrongRollbackTarget(c)
    ) {
      coreIds.add(c.id);
    }
    if (
      c.firstRunOrdinal !== null &&
      (!earliest || c.firstRunOrdinal < (earliest.firstRunOrdinal ?? Infinity))
    ) {
      earliest = c;
    }
  }
  return { coreIds, allowInitialRevert: !earliest || earliest.nativeHistoryPrunedAt == null };
}

export function collectRolloverRuns(
  entries: readonly TimelineEntry[],
): Map<RunId, OrchestrationV2RolloverKind> {
  const runs = new Map<RunId, OrchestrationV2RolloverKind>();
  for (const e of entries) {
    if (e.kind === "message" && e.message.runId !== null && e.message.rolloverKind !== undefined) {
      runs.set(e.message.runId, e.message.rolloverKind);
    }
  }
  return runs;
}

// Emits `"summary_request"` only while pending (transient handoff) and `"anchor"` permanently as a
// session-rollover divider on the user message that seeded the new core.
export function buildRolloverTimelineRow(
  rolloverRuns: ReadonlyMap<RunId, OrchestrationV2RolloverKind>,
  entry: Extract<TimelineEntry, { kind: "message" }>,
  pending: boolean,
  resolve: M,
): Extract<MessagesTimelineRow, { kind: "context-compaction" }> | null {
  const runId = entry.message.runId;
  const rolloverKind = runId !== null ? rolloverRuns.get(runId) : undefined;
  if (runId === null || entry.message.role !== "user") return null;
  if (rolloverKind === "anchor") {
    return {
      kind: "context-compaction",
      id: `rollover-anchor:${runId}`,
      createdAt: entry.createdAt,
      label: resolve(
        pending ? msg("Rolling over session") : msg("Session rolled over · context carried over"),
      ),
      tokenCounts: null,
      active: pending,
    };
  }
  return rolloverKind === "summary_request" && pending
    ? {
        kind: "context-compaction",
        id: `rollover-summary:${runId}`,
        createdAt: entry.createdAt,
        label: resolve(msg("Preparing session handoff")),
        tokenCounts: null,
        active: true,
      }
    : null;
}
