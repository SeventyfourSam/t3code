import {
  EventId,
  type MessageId,
  type RunId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import {
  checkpointIdForScopeOrdinal,
  checkpointRefForScopeOrdinal,
  makeRootRunScope,
} from "../orchestration-v2/CheckpointService.ts";

/** Imports may keep just the first prompt and a tail. Both directions must agree on every match. */
export function matchImportedMessages<T extends { role: string; text: string }>(
  stored: ReadonlyArray<{ role: string; text: string }>,
  native: ReadonlyArray<T>,
): T[] | undefined {
  const same = (i: number, j: number) =>
    stored[i]!.role === native[j]!.role && stored[i]!.text === native[j]!.text;
  const positions: number[] = [];
  let j = 0;
  for (let i = 0; i < stored.length; i++) {
    while (j < native.length && !same(i, j)) j++;
    if (j === native.length) return;
    positions.push(j++);
  }
  j = native.length - 1;
  for (let i = stored.length - 1; i >= 0; i--) {
    while (j >= 0 && !same(i, j)) j--;
    if (positions[i] !== j--) return;
  }
  return positions.map((pos) => native[pos]!);
}

export const nativeRunEvents = Effect.fn("NativeHistoryEvents.nativeRunEvents")(function* (input: {
  thread: OrchestrationV2AppThread;
  provider: OrchestrationV2ProviderThread;
  nativeId: string;
  nativeCursor: string | undefined;
  runId: RunId;
  userMessageId: MessageId;
  ordinal: number;
  turn: ReadonlyArray<OrchestrationV2ConversationMessage>;
  cwd: string;
  idAllocator: IdAllocator.IdAllocatorV2["Service"];
}) {
  const {
    thread,
    provider,
    nativeId,
    nativeCursor,
    runId,
    userMessageId,
    ordinal,
    turn,
    cwd,
    idAllocator,
  } = input;
  const threadId = thread.id;
  const first = turn[0]!;
  const events: OrchestrationV2DomainEvent[] = [];
  const at = turn.at(-1)!.updatedAt;
  const cursor = nativeCursor;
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
  if (rootNodeId && attemptId && providerTurnId && cursor && scope && checkpointId) {
    const common = {
      threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: provider.providerInstanceId,
      occurredAt: at,
    };
    const span = { startedAt: first.createdAt, completedAt: at };
    if (ordinal === 1) {
      const start = { scopeId: scope.id, ordinalWithinScope: 0 };
      events.push({
        ...common,
        type: "checkpoint.captured",
        id: EventId.make(`${runId}:start`),
        payload: {
          id: yield* checkpointIdForScopeOrdinal(idAllocator, start),
          threadId,
          scopeId: scope.id,
          runId: null,
          nodeId: rootNodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: yield* checkpointRefForScopeOrdinal(start),
          status: "missing",
          files: [],
          capturedAt: first.createdAt,
        },
      });
    }
    events.push(
      {
        ...common,
        type: "node.updated",
        id: EventId.make(`${runId}:root`),
        payload: {
          id: rootNodeId,
          rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId: provider.id,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scope.id,
          ...span,
        },
      },
      {
        ...common,
        type: "run-attempt.created",
        id: EventId.make(`${runId}:attempt`),
        payload: {
          id: attemptId,
          runId,
          rootNodeId,
          nativeThreadId: nativeId,
          attemptOrdinal: 1,
          providerInstanceId: provider.providerInstanceId,
          providerThreadId: provider.id,
          providerTurnId,
          reason: "initial",
          status: "completed",
          ...span,
        },
      },
      {
        ...common,
        type: "provider-turn.updated",
        id: EventId.make(`${runId}:turn`),
        payload: {
          id: providerTurnId,
          providerThreadId: provider.id,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          ordinal,
          status: "completed",
          ...span,
          nativeThreadRef: { driver: provider.driver, nativeId, strength: "strong" },
          nativeTurnRef: { driver: provider.driver, nativeId: cursor, strength: "strong" },
        },
      },
      {
        ...common,
        type: "checkpoint-scope.created",
        id: EventId.make(`${runId}:scope`),
        payload: scope,
      },
      {
        ...common,
        type: "checkpoint.captured",
        id: EventId.make(`${runId}:checkpoint`),
        payload: {
          id: checkpointId,
          threadId,
          scopeId: scope.id,
          runId,
          nodeId: rootNodeId,
          parentCheckpointId: null,
          ordinalWithinScope: ordinal,
          appRunOrdinal: ordinal,
          ref: yield* checkpointRefForScopeOrdinal({
            scopeId: scope.id,
            ordinalWithinScope: ordinal,
          }),
          status: "missing",
          files: [],
          capturedAt: at,
        },
      },
    );
  }
  events.push({
    type: "run.updated",
    threadId,
    runId,
    providerInstanceId: provider.providerInstanceId,
    id: EventId.make(`${runId}:completed`),
    occurredAt: at,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: provider.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: provider.id,
      userMessageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "completed",
      requestedAt: first.createdAt,
      startedAt: first.createdAt,
      completedAt: at,
      checkpointId,
      contextHandoffId: null,
    },
  });
  return events;
});
