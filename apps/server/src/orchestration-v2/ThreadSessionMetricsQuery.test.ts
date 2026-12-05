import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2GetThreadSessionMetricsResult,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadSessionMetricsQuery from "./ThreadSessionMetricsQuery.ts";

const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const providerDriver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId: providerInstanceId, model: "claude-opus-4-6" };

function makeThread(
  threadId: ThreadId,
  activeProviderThreadId: ProviderThreadId | null,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Session metrics query test",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const dummyDeps = Layer.mergeAll(
  NodeServices.layer,
  Layer.succeed(ServerConfig.ServerConfig, {
    stateDir: "/tmp/t3-session-metrics-test",
  } as never),
  Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
    get: () =>
      Effect.succeed({
        getCapabilities: () =>
          Effect.succeed({
            checkpointing: { providerCanRollbackConversation: true },
            threads: { canRollbackThread: true },
          }),
      }),
  } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape),
);

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(Layer.provideMerge(database));
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ThreadSessionMetricsQuery.layer.pipe(Layer.provide(Layer.mergeAll(stores, dummyDeps))),
);

const resultJsonCodec = Schema.toCodecJson(OrchestrationV2GetThreadSessionMetricsResult);

it.layer(layerTest)("ThreadSessionMetricsQuery", (it) => {
  it.effect(
    "computes SQLite Q&A vs work-item breakdown, core statuses, and RPC JSON round-trip",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const query = yield* ThreadSessionMetricsQuery.ThreadSessionMetricsQuery;

        const now = DateTime.makeUnsafe("2026-12-05T10:00:00.000Z");
        const later = DateTime.makeUnsafe("2026-12-05T10:05:00.000Z");
        const threadId = ThreadId.make("thread:metrics-sql");
        const core1Id = ProviderThreadId.make("pt:metrics:1");
        const core2Id = ProviderThreadId.make("pt:metrics:2");
        const run1Id = RunId.make("run:metrics:1");
        const run2Id = RunId.make("run:metrics:2");
        const rootNode1Id = NodeId.make("node:metrics:root:1");
        const rootNode2Id = NodeId.make("node:metrics:root:2");
        const userMsg1Id = MessageId.make("msg:metrics:user:1");
        const assistantMsg1Id = MessageId.make("msg:metrics:assistant:1");
        const userMsg2Id = MessageId.make("msg:metrics:user:2");
        const assistantMsg2Id = MessageId.make("msg:metrics:assistant:2");

        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("ev:m:1"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: makeThread(threadId, core2Id, now),
          },
          {
            id: EventId.make("ev:m:2"),
            type: "provider-thread.updated",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: core1Id,
              driver: providerDriver,
              providerInstanceId,
              providerSessionId: null,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: providerDriver,
                nativeId: "native-core-1",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "archived",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              pendingRollover: false,
              nativeHistoryPrunedAt: later,
              freedNativeBytes: 4096,
              createdAt: now,
              updatedAt: later,
            },
          },
          {
            id: EventId.make("ev:m:3"),
            type: "provider-thread.updated",
            threadId,
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: core2Id,
              driver: providerDriver,
              providerInstanceId,
              providerSessionId: null,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: providerDriver,
                nativeId: "native-core-2",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 2,
              lastRunOrdinal: 2,
              handoffIds: [],
              forkedFrom: null,
              pendingRollover: false,
              createdAt: later,
              updatedAt: later,
            },
          },
          {
            id: EventId.make("ev:m:4"),
            type: "run.created",
            threadId,
            runId: run1Id,
            nodeId: rootNode1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: run1Id,
              threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: core1Id,
              userMessageId: userMsg1Id,
              rootNodeId: rootNode1Id,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("ev:m:5"),
            type: "run.created",
            threadId,
            runId: run2Id,
            nodeId: rootNode2Id,
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: run2Id,
              threadId,
              ordinal: 2,
              providerInstanceId,
              modelSelection,
              providerThreadId: core2Id,
              userMessageId: userMsg2Id,
              rootNodeId: rootNode2Id,
              activeAttemptId: null,
              status: "completed",
              requestedAt: later,
              startedAt: later,
              completedAt: later,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("ev:m:6"),
            type: "message.updated",
            threadId,
            runId: run1Id,
            nodeId: rootNode1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: userMsg1Id,
              threadId,
              runId: run1Id,
              nodeId: rootNode1Id,
              role: "user",
              text: "First formal prompt",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:m:7"),
            type: "message.updated",
            threadId,
            runId: run1Id,
            nodeId: rootNode1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: assistantMsg1Id,
              threadId,
              runId: run1Id,
              nodeId: rootNode1Id,
              role: "assistant",
              text: "First answer",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:m:8"),
            type: "message.updated",
            threadId,
            runId: run2Id,
            nodeId: rootNode2Id,
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: userMsg2Id,
              threadId,
              runId: run2Id,
              nodeId: rootNode2Id,
              role: "user",
              text: "Second formal prompt",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: later,
              updatedAt: later,
            },
          },
          {
            id: EventId.make("ev:m:9"),
            type: "message.updated",
            threadId,
            runId: run2Id,
            nodeId: rootNode2Id,
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: assistantMsg2Id,
              threadId,
              runId: run2Id,
              nodeId: rootNode2Id,
              role: "assistant",
              text: "Second answer",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: later,
              updatedAt: later,
            },
          },
          {
            id: EventId.make("ev:m:10"),
            type: "turn-item.updated",
            threadId,
            runId: run2Id,
            nodeId: rootNode2Id,
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: TurnItemId.make("ti:m:user:2"),
              threadId,
              runId: run2Id,
              nodeId: rootNode2Id,
              providerThreadId: core2Id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: later,
              completedAt: later,
              updatedAt: later,
              type: "user_message",
              messageId: userMsg2Id,
              text: "Second formal prompt",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
            },
          },
          {
            id: EventId.make("ev:m:11"),
            type: "turn-item.updated",
            threadId,
            runId: run2Id,
            nodeId: rootNode2Id,
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: TurnItemId.make("ti:m:cmd:2"),
              threadId,
              runId: run2Id,
              nodeId: rootNode2Id,
              providerThreadId: core2Id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Run tests",
              startedAt: later,
              completedAt: later,
              updatedAt: later,
              type: "command_execution",
              input: "vp test",
              output: "all passed",
              exitCode: 0,
            },
          },
          {
            id: EventId.make("ev:m:12"),
            type: "turn-item.updated",
            threadId,
            runId: run2Id,
            nodeId: rootNode2Id,
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: TurnItemId.make("ti:m:reasoning:2"),
              threadId,
              runId: run2Id,
              nodeId: rootNode2Id,
              providerThreadId: core2Id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 3,
              status: "completed",
              title: null,
              startedAt: later,
              completedAt: later,
              updatedAt: later,
              type: "reasoning",
              text: "Checking query columns",
              streaming: false,
            },
          },
        ];

        yield* sink.write({ events });

        const metrics = yield* query.getThreadSessionMetrics({ threadId });

        assert.strictEqual(metrics.threadId, threadId);
        assert.strictEqual(metrics.activeProviderSupportsRollback, true);
        assert.strictEqual(metrics.cores.length, 2);
        // Newest core first
        assert.strictEqual(metrics.cores[0]?.providerThreadId, core2Id);
        assert.strictEqual(metrics.cores[0]?.status, "active");
        assert.strictEqual(metrics.cores[0]?.coreIndex, 2);
        assert.strictEqual(metrics.cores[1]?.providerThreadId, core1Id);
        assert.strictEqual(metrics.cores[1]?.status, "pruned");
        assert.strictEqual(metrics.cores[1]?.freedNativeBytes, 4096);

        assert.strictEqual(metrics.totals.activeCoreCount, 1);
        assert.strictEqual(metrics.totals.prunedCoreCount, 1);
        assert.strictEqual(metrics.totals.freedNativeBytes, 4096);

        assert.strictEqual(metrics.sqlite.qaRunCount, 2);
        assert.strictEqual(metrics.sqlite.workItemCount, 2);
        assert.isAbove(metrics.sqlite.qaBytes, 0);
        assert.isAbove(metrics.sqlite.workItemBytes, 0);
        assert.strictEqual(
          metrics.sqlite.totalBytes,
          metrics.sqlite.qaBytes + metrics.sqlite.workItemBytes,
        );
        // Run 1 is outside the hot zone (formalIntentRunIds only has run 2) and has no work items.
        assert.strictEqual(metrics.sqlite.prunedRunCount, 1);

        // Verify RPC wire JSON encode/decode succeeds cleanly.
        const encoded = yield* Schema.encodeEffect(resultJsonCodec)(metrics);
        const decoded = yield* Schema.decodeEffect(resultJsonCodec)(encoded);
        assert.strictEqual(decoded.threadId, threadId);
        assert.strictEqual(decoded.cores.length, 2);
      }),
  );

  it.effect("returns zeroed metrics for a newly created thread with no runs or cores", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const query = yield* ThreadSessionMetricsQuery.ThreadSessionMetricsQuery;
      const now = DateTime.makeUnsafe("2026-12-05T10:10:00.000Z");
      const threadId = ThreadId.make("thread:metrics-empty");

      yield* sink.write({
        events: [
          {
            id: EventId.make("ev:empty:1"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: makeThread(threadId, null, now),
          },
        ],
      });

      const metrics = yield* query.getThreadSessionMetrics({ threadId });
      assert.strictEqual(metrics.cores.length, 0);
      assert.strictEqual(metrics.hotZoneTurns.length, 0);
      assert.strictEqual(metrics.sqlite.totalBytes, 0);
      assert.strictEqual(metrics.sqlite.workItemCount, 0);
      assert.strictEqual(metrics.totals.totalBytes, 0);
    }),
  );
});
