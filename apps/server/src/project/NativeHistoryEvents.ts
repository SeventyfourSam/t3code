/**
 * Pure domain-event builders aligning imported native CLI transcripts with orchestration v2 runs, nodes, and checkpoints.
 * Called by `project/custom/NativeBoundThreadSync.ts` during native history reconciliation and `v1_import` adoption.
 * Uses `IdAllocatorV2` and `CheckpointService` to synthesize deterministic events with no storage or I/O side effects.
 */
import * as C from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import {
  checkpointIdForScopeOrdinal,
  checkpointRefForScopeOrdinal,
  makeRootRunScope,
} from "../orchestration-v2/CheckpointService.ts";

// Requires a unique subsequence alignment: forward and backward greedy passes must pick identical indices, rejecting ambiguous repeats.
export function matchImportedMessages<T extends { role: string; text: string }>(
  stored: ReadonlyArray<{ role: string; text: string }>,
  native: ReadonlyArray<T>,
): T[] | undefined {
  const same = (i: number, j: number) =>
    stored[i]!.role === native[j]!.role && stored[i]!.text === native[j]!.text;
  const pos: number[] = [];
  for (let i = 0, j = 0; i < stored.length; i++) {
    while (j < native.length && !same(i, j)) j++;
    if (j === native.length) return;
    pos.push(j++);
  }
  for (let i = stored.length - 1, j = native.length - 1; i >= 0; i--) {
    while (j >= 0 && !same(i, j)) j--;
    if (pos[i] !== j--) return;
  }
  return pos.map((p) => native[p]!);
}

export const nativeRunEvents = Effect.fn("NativeHistoryEvents.nativeRunEvents")(function* (
  thread: C.OrchestrationV2AppThread,
  provider: C.OrchestrationV2ProviderThread,
  nativeId: string,
  cursor: string | undefined,
  runId: C.RunId,
  userMessageId: C.MessageId,
  ordinal: number,
  turn: ReadonlyArray<C.OrchestrationV2ConversationMessage>,
  cwd: string,
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
) {
  const threadId = thread.id;
  const first = turn[0]!;
  const at = turn.at(-1)!.updatedAt;
  const done = { status: "completed" as const, startedAt: first.createdAt, completedAt: at };
  const strong = (nid: string) => ({
    driver: provider.driver,
    nativeId: nid,
    strength: "strong" as const,
  });
  const providerTurnId = cursor
    ? idAllocator.derive.providerTurn({ driver: provider.driver, nativeTurnId: cursor })
    : null;
  const rootNodeId = providerTurnId ? idAllocator.derive.rootNode({ runId }) : null;
  const attemptId = providerTurnId
    ? idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 })
    : null;
  const scope = rootNodeId
    ? yield* makeRootRunScope({
        idAllocator,
        threadId,
        runId,
        rootNodeId,
        providerThreadId: provider.id,
        cwd,
        createdAt: first.createdAt,
      })
    : null;
  const checkpointId = scope
    ? yield* checkpointIdForScopeOrdinal(idAllocator, {
        scopeId: scope.id,
        ordinalWithinScope: ordinal,
      })
    : null;
  const events: C.OrchestrationV2DomainEvent[] = [];

  // Emit root node, attempt, provider turn, and missing-status checkpoints only when a native turn cursor exists (ordinal 1 adds a 0-anchor).
  if (rootNodeId && attemptId && providerTurnId && cursor && scope && checkpointId) {
    const common = {
      threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: provider.providerInstanceId,
      occurredAt: at,
    };
    const cpEv = Effect.fnUntraced(function* (
      suffix: string,
      ord: number,
      id: typeof checkpointId,
      capturedAt: typeof at,
      evRunId: C.RunId | null,
      appRunOrdinal: number | null,
    ) {
      return {
        ...common,
        type: "checkpoint.captured" as const,
        id: C.EventId.make(`${runId}:${suffix}`),
        payload: {
          id,
          threadId,
          scopeId: scope.id,
          runId: evRunId,
          nodeId: rootNodeId,
          parentCheckpointId: null,
          ordinalWithinScope: ord,
          appRunOrdinal,
          ref: yield* checkpointRefForScopeOrdinal({ scopeId: scope.id, ordinalWithinScope: ord }),
          status: "missing" as const,
          files: [],
          capturedAt,
        },
      };
    });
    if (ordinal === 1) {
      const startId = yield* checkpointIdForScopeOrdinal(idAllocator, {
        scopeId: scope.id,
        ordinalWithinScope: 0,
      });
      events.push(yield* cpEv("start", 0, startId, first.createdAt, null, null));
    }
    const base = { ...done, providerThreadId: provider.id, providerTurnId };
    events.push(
      {
        ...common,
        type: "node.updated",
        id: C.EventId.make(`${runId}:root`),
        payload: {
          ...base,
          id: rootNodeId,
          rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          kind: "root_turn",
          countsForRun: true,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scope.id,
        },
      },
      {
        ...common,
        type: "run-attempt.created",
        id: C.EventId.make(`${runId}:attempt`),
        payload: {
          ...base,
          id: attemptId,
          runId,
          rootNodeId,
          nativeThreadId: nativeId,
          attemptOrdinal: 1,
          providerInstanceId: provider.providerInstanceId,
          reason: "initial",
        },
      },
      {
        ...common,
        type: "provider-turn.updated",
        id: C.EventId.make(`${runId}:turn`),
        payload: {
          ...done,
          id: providerTurnId,
          providerThreadId: provider.id,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          ordinal,
          nativeThreadRef: strong(nativeId),
          nativeTurnRef: strong(cursor),
        },
      },
      {
        ...common,
        type: "checkpoint-scope.created",
        id: C.EventId.make(`${runId}:scope`),
        payload: scope,
      },
      yield* cpEv("checkpoint", ordinal, checkpointId, at, runId, ordinal),
    );
  }
  events.push({
    type: "run.updated",
    threadId,
    runId,
    providerInstanceId: provider.providerInstanceId,
    id: C.EventId.make(`${runId}:completed`),
    occurredAt: at,
    payload: {
      ...done,
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: provider.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: provider.id,
      userMessageId,
      rootNodeId,
      activeAttemptId: attemptId,
      requestedAt: first.createdAt,
      checkpointId,
      contextHandoffId: null,
    },
  });
  return events;
});
