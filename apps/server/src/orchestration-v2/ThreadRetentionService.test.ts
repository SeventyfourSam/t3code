import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadRetentionService from "./ThreadRetentionService.ts";

const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const providerDriver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId: providerInstanceId, model: "claude-opus-4-6" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Retention pruning test",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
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
  Layer.succeed(ServerConfig.ServerConfig, {
    stateDir: "/tmp/t3-retention-test",
  } as never),
  Layer.succeed(Orchestrator.OrchestratorV2, {} as Orchestrator.OrchestratorV2Shape),
  Layer.succeed(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    {} as ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape,
  ),
  Layer.succeed(
    CheckpointService.CheckpointServiceV2,
    {} as CheckpointService.CheckpointServiceV2Shape,
  ),
);

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ThreadRetentionService.layer.pipe(Layer.provide(Layer.mergeAll(stores, dummyDeps))),
);

it.layer(layerTest)("ThreadRetentionService", (it) => {
  it.effect(
    "prunes archived tool/reasoning work items and orphan leaf nodes while preserving Q&A, FTS search, and trigger counts",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const retention = yield* ThreadRetentionService.ThreadRetentionService;
        const sql = yield* SqlClient.SqlClient;

        const now = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
        const threadId = ThreadId.make("thread:prune-sql");
        const coreId = ProviderThreadId.make("pt:1");
        const runId = RunId.make("run:1");
        const rootNodeId = NodeId.make("node:root:1");
        const toolNodeId = NodeId.make("node:tool:1");
        const userMsgId = MessageId.make("msg:user:1");
        const assistantMsgId = MessageId.make("msg:assistant:1");

        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("ev:1"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: makeThread(threadId, now),
          },
          {
            id: EventId.make("ev:2"),
            type: "run.created",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: coreId,
              userMessageId: userMsgId,
              rootNodeId,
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
            id: EventId.make("ev:3"),
            type: "node.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: rootNodeId,
              threadId,
              runId,
              parentNodeId: null,
              rootNodeId,
              kind: "root_turn",
              status: "completed",
              countsForRun: true,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("ev:4"),
            type: "node.updated",
            threadId,
            runId,
            nodeId: toolNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: toolNodeId,
              threadId,
              runId,
              parentNodeId: rootNodeId,
              rootNodeId,
              kind: "tool_call",
              status: "completed",
              countsForRun: false,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("ev:5"),
            type: "message.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: userMsgId,
              threadId,
              runId,
              nodeId: rootNodeId,
              role: "user",
              text: "Find the quantum_flux_widget bug",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:6"),
            type: "message.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: assistantMsgId,
              threadId,
              runId,
              nodeId: rootNodeId,
              role: "assistant",
              text: "Fixed the quantum_flux_widget bug cleanly.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:7"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("ti:user:1"),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId: userMsgId,
              inputIntent: "turn_start",
              createdBy: "user",
              creationSource: "web",
              text: "Find the quantum_flux_widget bug",
              attachments: [],
            },
          },
          {
            id: EventId.make("ev:8"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: toolNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("ti:tool:1"),
              threadId,
              runId,
              nodeId: toolNodeId,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Read big file",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "dynamic_tool",
              toolName: "read_file",
              input: { path: "big.ts" },
              output: { body: "x".repeat(4000) },
            },
          },
          {
            id: EventId.make("ev:9"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: toolNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("ti:cmd:1"),
              threadId,
              runId,
              nodeId: toolNodeId,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 3,
              status: "completed",
              title: "Run tests",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: "vp test",
              output: "verbose log output",
              exitCode: 0,
            },
          },
          {
            id: EventId.make("ev:10"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("ti:reason:1"),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 4,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "reasoning",
              text: "Long internal chain of thought...",
              streaming: false,
            },
          },
          {
            id: EventId.make("ev:11"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("ti:assistant:1"),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 5,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: assistantMsgId,
              text: "Fixed the quantum_flux_widget bug cleanly.",
              streaming: false,
            },
          },
          {
            id: EventId.make("ev:12"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("ti:compact:1"),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: coreId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 6,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "compaction",
              driver: providerDriver,
            },
          },
        ];

        yield* sink.write({ events });

        const prunedEventFiber = yield* retention.streamPrunedItems.pipe(
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const pruned = yield* retention.pruneArchivedWorkItems({
          threadId,
          runIds: [runId],
          keepPlanItems: true,
        });

        assert.strictEqual(pruned.deletedItemCount, 3);
        assert.strictEqual(pruned.deletedNodeCount, 1);

        const prunedEvent = Option.getOrThrow(yield* Fiber.join(prunedEventFiber));
        assert.strictEqual(prunedEvent.threadId, threadId);
        assert.deepStrictEqual(prunedEvent.itemIds.toSorted(), [
          "ti:cmd:1",
          "ti:reason:1",
          "ti:tool:1",
        ]);

        const after = yield* projections.getThreadRecords(
          threadId,
          ["turnItems", "messages", "nodes", "runs"],
          {},
        );
        assert.deepStrictEqual(after.turnItems.map((i) => i.type).toSorted(), [
          "assistant_message",
          "compaction",
          "user_message",
        ]);
        assert.strictEqual(after.messages.length, 2);
        assert.strictEqual(after.runs.length, 1);
        assert.deepStrictEqual(
          after.nodes.map((n) => n.id),
          [rootNodeId],
        );

        // Verify trigger-maintained thread item count matches remaining 3 turn items.
        const countRows = yield* sql<{ readonly item_count: number }>`
          SELECT item_count FROM orchestration_v2_projection_thread_item_counts
          WHERE thread_id = ${threadId}
        `;
        assert.strictEqual(countRows[0]?.item_count, 3);

        // Verify FTS5 message search index still matches preserved Q&A text.
        const ftsRows = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH 'quantum_flux_widget'
        `;
        assert.isTrue(ftsRows.length >= 1);
      }),
  );
});
