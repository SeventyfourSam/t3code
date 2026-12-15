import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2GetThreadSessionMetricsResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ThreadSessionMetricsQuery from "../ThreadSessionMetricsQuery.ts";

const claudeInstance = ProviderInstanceId.make("claudeAgent");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeModel: ModelSelection = { instanceId: claudeInstance, model: "claude-opus-4-6" };

function makeThread(
  threadId: ThreadId,
  activeProviderThreadId: ProviderThreadId | null,
  now: DateTime.Utc,
  instanceId = claudeInstance,
  modelSelection = claudeModel,
): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Session metrics query test",
    providerInstanceId: instanceId,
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

function makeFixture(
  threadId: ThreadId,
  instanceId = claudeInstance,
  driver = claudeDriver,
  modelSelection = claudeModel,
) {
  let seq = 0;
  const evId = () => EventId.make(`ev:${threadId}:${++seq}`);
  return {
    threadCreated: (
      activeCoreId: ProviderThreadId | null,
      occurredAt: DateTime.Utc,
    ): OrchestrationV2DomainEvent => ({
      id: evId(),
      type: "thread.created",
      threadId,
      providerInstanceId: instanceId,
      occurredAt,
      payload: makeThread(threadId, activeCoreId, occurredAt, instanceId, modelSelection),
    }),
    core: (
      id: ProviderThreadId,
      nativeId: string,
      occurredAt: DateTime.Utc,
      extra?: Partial<OrchestrationV2ProviderThread>,
    ): OrchestrationV2DomainEvent => ({
      id: evId(),
      type: "provider-thread.updated",
      threadId,
      providerInstanceId: instanceId,
      occurredAt,
      payload: {
        id,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: occurredAt,
        updatedAt: occurredAt,
        ...extra,
      },
    }),
    run: (
      id: RunId,
      ordinal: number,
      providerThreadId: ProviderThreadId,
      userMessageId: MessageId,
      rootNodeId: NodeId,
      occurredAt: DateTime.Utc,
      freshContext?: boolean,
    ): OrchestrationV2DomainEvent => ({
      id: evId(),
      type: "run.created",
      threadId,
      runId: id,
      nodeId: rootNodeId,
      providerInstanceId: instanceId,
      occurredAt,
      payload: {
        id,
        threadId,
        ordinal,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId,
        rootNodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: occurredAt,
        startedAt: occurredAt,
        completedAt: occurredAt,
        checkpointId: null,
        contextHandoffId: null,
        ...(freshContext ? { freshContext: true } : {}),
      },
    }),
    msg: (
      id: MessageId,
      runId: RunId,
      nodeId: NodeId,
      role: "user" | "assistant",
      text: string,
      occurredAt: DateTime.Utc,
    ): OrchestrationV2DomainEvent => ({
      id: evId(),
      type: "message.updated",
      threadId,
      runId,
      nodeId,
      providerInstanceId: instanceId,
      occurredAt,
      payload: {
        id,
        threadId,
        runId,
        nodeId,
        role,
        text,
        attachments: [],
        streaming: false,
        createdBy: role === "user" ? "user" : "agent",
        creationSource: role === "user" ? "web" : "provider",
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    }),
    item: (
      runId: RunId,
      nodeId: NodeId,
      providerThreadId: ProviderThreadId,
      occurredAt: DateTime.Utc,
      id: string,
      ordinal: number,
      title: string | null,
      fields: Record<string, unknown>,
    ): OrchestrationV2DomainEvent => ({
      id: evId(),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId,
      providerInstanceId: instanceId,
      occurredAt,
      payload: {
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title,
        startedAt: occurredAt,
        completedAt: occurredAt,
        updatedAt: occurredAt,
        ...fields,
      } as OrchestrationV2TurnItem,
    }),
  };
}

const dummyDeps = Layer.mergeAll(
  NodeServices.layer,
  Layer.succeed(ServerConfig.ServerConfig, { stateDir: "/tmp/t3-session-metrics-test" } as never),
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
const stores = Layer.mergeAll(
  database,
  EventStore.layer.pipe(Layer.provideMerge(database)),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provideMerge(database)),
);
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
        const root1Id = NodeId.make("node:metrics:root:1");
        const root2Id = NodeId.make("node:metrics:root:2");
        const user1Id = MessageId.make("msg:metrics:user:1");
        const assistant1Id = MessageId.make("msg:metrics:assistant:1");
        const user2Id = MessageId.make("msg:metrics:user:2");
        const assistant2Id = MessageId.make("msg:metrics:assistant:2");
        const f = makeFixture(threadId);

        yield* sink.write({
          events: [
            f.threadCreated(core2Id, now),
            f.core(core1Id, "native-core-1", now, {
              status: "archived",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              pendingRollover: false,
              nativeHistoryPrunedAt: later,
              freedNativeBytes: 4096,
              updatedAt: later,
            }),
            f.core(core2Id, "native-core-2", later, {
              firstRunOrdinal: 2,
              lastRunOrdinal: 2,
              pendingRollover: false,
            }),
            f.run(run1Id, 1, core1Id, user1Id, root1Id, now),
            f.run(run2Id, 2, core2Id, user2Id, root2Id, later, true),
            f.core(ProviderThreadId.make("pt:metrics:shadow:1"), "native-core-1", now, {
              status: "archived",
            }),
            f.core(ProviderThreadId.make("pt:metrics:shadow:2"), "native-core-2", later, {
              status: "archived",
            }),
            f.msg(user1Id, run1Id, root1Id, "user", "First formal prompt", now),
            f.msg(assistant1Id, run1Id, root1Id, "assistant", "First answer", now),
            f.msg(user2Id, run2Id, root2Id, "user", "Second formal prompt", later),
            f.msg(assistant2Id, run2Id, root2Id, "assistant", "Second answer", later),
            f.item(run2Id, root2Id, core2Id, later, "ti:m:user:2", 1, null, {
              type: "user_message",
              messageId: user2Id,
              text: "Second formal prompt",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
            }),
            f.item(run2Id, root2Id, core2Id, later, "ti:m:cmd:2", 2, "Run tests", {
              type: "command_execution",
              input: "vp test",
              output: "all passed",
              exitCode: 0,
            }),
            f.item(run2Id, root2Id, core2Id, later, "ti:m:reasoning:2", 3, null, {
              type: "reasoning",
              text: "Checking query columns",
              streaming: false,
            }),
          ],
        });

        const metrics = yield* query.getThreadSessionMetrics({ threadId });
        assert.strictEqual(metrics.threadId, threadId);
        assert.strictEqual(metrics.activeProviderSupportsRollback, true);
        assert.strictEqual(metrics.cores.length, 2);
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
        assert.strictEqual(metrics.sqlite.prunedRunCount, 1);

        const encoded = yield* Schema.encodeEffect(resultJsonCodec)(metrics);
        const decoded = yield* Schema.decodeEffect(resultJsonCodec)(encoded);
        assert.strictEqual(decoded.threadId, threadId);
        assert.strictEqual(decoded.cores.length, 2);
      }),
  );

  it.effect(
    "omits hot rollback anchors and counts retired-core pruned runs for non-rollbackable Antigravity threads",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const query = yield* ThreadSessionMetricsQuery.ThreadSessionMetricsQuery;
        const now = DateTime.makeUnsafe("2026-12-05T10:15:00.000Z");
        const later = DateTime.makeUnsafe("2026-12-05T10:20:00.000Z");
        const agyInstance = ProviderInstanceId.make("antigravity");
        const agyDriver = ProviderDriverKind.make("antigravity");
        const threadId = ThreadId.make("thread:metrics-agy");
        const core1Id = ProviderThreadId.make("pt:agy:1");
        const core2Id = ProviderThreadId.make("pt:agy:2");
        const run1Id = RunId.make("run:agy:1");
        const run2Id = RunId.make("run:agy:2");
        const root1Id = NodeId.make("node:agy:1");
        const root2Id = NodeId.make("node:agy:2");
        const user1Id = MessageId.make("msg:agy:u1");
        const user2Id = MessageId.make("msg:agy:u2");
        const f = makeFixture(threadId, agyInstance, agyDriver, {
          instanceId: agyInstance,
          model: "gemini-4-neon",
        });

        yield* sink.write({
          events: [
            f.threadCreated(core2Id, now),
            f.core(core1Id, "agy-native-1", now, {
              status: "archived",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              nativeHistoryPrunedAt: later,
              freedNativeBytes: 8192,
              updatedAt: later,
            }),
            f.core(core2Id, "agy-native-2", later, { firstRunOrdinal: 2, lastRunOrdinal: 2 }),
            f.run(run1Id, 1, core1Id, user1Id, root1Id, now),
            f.run(run2Id, 2, core2Id, user2Id, root2Id, later),
            f.msg(user1Id, run1Id, root1Id, "user", "First AGY prompt", now),
            f.msg(user2Id, run2Id, root2Id, "user", "Second AGY prompt", later),
          ],
        });

        const metrics = yield* query.getThreadSessionMetrics({ threadId });
        assert.strictEqual(metrics.activeProviderSupportsRollback, false);
        assert.strictEqual(metrics.hotZoneTurns.length, 0);
        assert.strictEqual(metrics.cores.length, 2);
        assert.strictEqual(metrics.sqlite.prunedRunCount, 1);
      }),
  );

  it.effect(
    "preserves activeProviderThreadId and rollover metadata across retired-core pruning and adapter updates in SQLite",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-12-05T10:30:00.000Z");
        const later = DateTime.makeUnsafe("2026-12-05T10:35:00.000Z");
        const threadId = ThreadId.make("thread:metrics-preserve");
        const core1Id = ProviderThreadId.make("pt:preserve:1");
        const core2Id = ProviderThreadId.make("pt:preserve:2");
        const f = makeFixture(threadId);

        yield* sink.write({
          events: [
            f.threadCreated(core2Id, now),
            f.core(core2Id, "pres-2", now, {
              firstRunOrdinal: 2,
              lastRunOrdinal: 2,
              pendingRollover: true,
            }),
            f.core(core1Id, "pres-1", later, {
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              nativeHistoryPrunedAt: later,
              freedNativeBytes: 2048,
              createdAt: now,
            }),
            f.core(core2Id, "pres-2", later, {
              status: "active",
              firstRunOrdinal: 2,
              lastRunOrdinal: 3,
              createdAt: now,
            }),
          ],
        });

        const records = yield* projections.getThreadRecords(threadId, ["providerThreads"], {});
        assert.strictEqual(records.thread.activeProviderThreadId, core2Id);
        assert.strictEqual(
          records.providerThreads.find((pt) => pt.id === core2Id)?.pendingRollover,
          true,
        );
      }),
  );

  it.effect("returns zeroed metrics for a newly created thread with no runs or cores", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const query = yield* ThreadSessionMetricsQuery.ThreadSessionMetricsQuery;
      const now = DateTime.makeUnsafe("2026-12-05T10:10:00.000Z");
      const threadId = ThreadId.make("thread:metrics-empty");
      const f = makeFixture(threadId);

      yield* sink.write({ events: [f.threadCreated(null, now)] });

      const metrics = yield* query.getThreadSessionMetrics({ threadId });
      assert.strictEqual(metrics.cores.length, 0);
      assert.strictEqual(metrics.hotZoneTurns.length, 0);
      assert.strictEqual(metrics.sqlite.totalBytes, 0);
      assert.strictEqual(metrics.sqlite.workItemCount, 0);
      assert.strictEqual(metrics.totals.totalBytes, 0);
    }),
  );
});
