import {
  CommandId,
  EventId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterThreadSnapshot,
  ProviderHistoryTool,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../../orchestration-v2/importedHistory.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../../orchestration-v2/ThreadDeletion.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import {
  isTrafficThreadCircuitTripped,
  reportTrafficColdStart,
} from "../../traffic/TrafficMonitorHook.ts";
import * as AgentSessionScanner from "../AgentSessionScanner.ts";
import { matchImportedMessages, nativeRunEvents } from "../NativeHistoryEvents.ts";
import * as ProjectService from "../ProjectService.ts";

const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";
const PATHLESS_SYNC_COOLDOWN_MS = 5 * 60_000;
const ACTIVE_RUN_STATUSES = ["preparing", "starting", "running", "waiting", "queued"] as const;

function messageEvents(input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistory.ImportedHistoryMessage;
  readonly existing?: { readonly messageId?: MessageId; readonly itemId: TurnItemId };
  readonly native?: {
    readonly sourceId: MessageId;
    readonly runId: RunId | null;
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
  };
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const suffix = input.native
    ? `native:${input.native.providerThreadId}:${input.native.sourceId}`
    : String(input.index).padStart(6, "0");
  const messageId = input.existing?.messageId ?? MessageId.make(`${input.threadId}:${suffix}`);
  const turnItemId =
    input.existing?.itemId ??
    TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${input.threadId}:${suffix}`);
  const at = DateTime.makeUnsafe(input.message.createdAt);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: input.native?.runId ?? null,
    nodeId: null,
    providerThreadId: input.native?.providerThreadId ?? null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.index + 1,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(input.existing ? `adopt:${input.native?.runId}:${turnItemId}` : turnItemId),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });
  if (input.message.role === "reasoning") {
    return [
      turnItemEvent({ ...common, type: "reasoning", text: input.message.text, streaming: false }),
    ];
  }
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: input.native?.runId ?? null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: [],
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          streaming: false,
        };
  return [
    {
      id: EventId.make(
        `${input.existing ? "adopt:" + input.native?.runId : IMPORT_EVENT_PREFIX}:message:${input.threadId}:${suffix}`,
      ),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
  ];
}

function nativeMessageEvents(
  threadId: ThreadId,
  provider: OrchestrationV2ProviderThread,
  runId: RunId | null,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  reasoning: ReadonlySet<MessageId>,
  startIndex = 0,
  existing = new Map<MessageId, { messageId?: MessageId; itemId: TurnItemId }>(),
  toolsByMessage: ReadonlyMap<MessageId, ReadonlyArray<ProviderHistoryTool>> = new Map(),
) {
  let index = startIndex;
  return messages.flatMap((message) => {
    const events = [
      ...messageEvents({
        threadId,
        index: index++,
        native: { sourceId: message.id, runId, providerThreadId: provider.id },
        ...(existing.has(message.id) ? { existing: existing.get(message.id)! } : {}),
        message: {
          role: reasoning.has(message.id)
            ? "reasoning"
            : message.role === "user"
              ? "user"
              : "assistant",
          text: message.text,
          createdAt: DateTime.formatIso(message.createdAt),
        },
      }),
    ];
    for (const tool of toolsByMessage.get(message.id) ?? []) {
      const id = TurnItemId.make(`${threadId}:native:${provider.id}:tool:${tool.nativeId}`);
      events.push({
        id: EventId.make(id),
        type: "turn-item.updated",
        threadId,
        occurredAt: message.updatedAt,
        payload: {
          id,
          threadId,
          runId,
          nodeId: null,
          providerThreadId: provider.id,
          providerTurnId: null,
          nativeItemRef: { driver: provider.driver, nativeId: tool.nativeId, strength: "strong" },
          parentItemId: null,
          ordinal: ++index,
          status: tool.status,
          title: null,
          startedAt: message.createdAt,
          completedAt: message.updatedAt,
          updatedAt: message.updatedAt,
          ...tool.detail,
        },
      });
    }
    return events;
  });
}

export const makeNativeBoundThreadSync = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const digestOpt = yield* Effect.serviceOption(Digest.Digest);
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const fallback =
    Option.isNone(digestOpt) || Option.isNone(fsOpt) || Option.isNone(pathOpt)
      ? yield* Effect.gen(function* () {
          const digest = yield* Digest.Digest;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          return { digest, fs, path };
        }).pipe(Effect.provide(Layer.merge(NodeCrypto.layerDigest, NodeServices.layer)))
      : null;
  const digest = Option.getOrElse(digestOpt, () => fallback!.digest);
  const defaultFs = Option.getOrElse(fsOpt, () => fallback!.fs);
  const defaultPath = Option.getOrElse(pathOpt, () => fallback!.path);
  const provideHistoryServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(FileSystem.FileSystem, defaultFs),
      Effect.provideService(Path.Path, defaultPath),
    );
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

  const readSnapshotRaw = Effect.fn("NativeBoundThreadSync.readSnapshot")(function* (
    thread: OrchestrationV2AppThread,
    providerThread: OrchestrationV2ProviderThread,
    nativeThreadId: string,
    workspaceRoot: string,
  ) {
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: thread.id,
    });
    const adapter = yield* registry.get(providerThread.providerInstanceId);
    const historyFiles = adapter.historyFilesFor?.(nativeThreadId);
    const file = historyFiles?.transcript;
    const known = providerThread.nativeMetadata?.observedHistory;
    if (
      file &&
      known?.nativeId === nativeThreadId &&
      known.path === file &&
      known.profile === file
    ) {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(file))) {
        const companions = yield* Effect.forEach(historyFiles?.companions ?? [], (p) =>
          fs.exists(p),
        );
        return {
          providerThread,
          messages: [],
          runtimeRequests: [],
          historyProfile: file,
          ...(companions.some(Boolean) ? {} : { historyMissing: true as const }),
        } satisfies ProviderAdapterThreadSnapshot;
      }
    }
    if (isTrafficThreadCircuitTripped(thread.id)) {
      return {
        providerThread,
        messages: [],
        runtimeRequests: [],
        ...(file ? { historyProfile: file } : {}),
      } satisfies ProviderAdapterThreadSnapshot;
    }
    const coldStartAt = yield* Clock.currentTimeMillis;
    return yield* adapter
      .openSession({
        threadId: thread.id,
        providerSessionId,
        modelSelection: { ...thread.modelSelection, instanceId: providerThread.providerInstanceId },
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? workspaceRoot,
        },
        initialNativeThreadId: nativeThreadId,
        readHistoryOnly: true,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap((session) => session.readThreadSnapshot({ providerThread })),
        Effect.tap(() =>
          providerThread.driver === "claudeAgent"
            ? Effect.void
            : Clock.currentTimeMillis.pipe(
                Effect.tap((finishedAt) =>
                  Effect.sync(() =>
                    reportTrafficColdStart({
                      provider: providerThread.driver,
                      reason: "history_sync",
                      threadId: thread.id,
                      durationMs: Math.max(0, finishedAt - coldStartAt),
                      detail: nativeThreadId,
                    }),
                  ),
                ),
              ),
        ),
        Effect.map((snapshot) =>
          file && snapshot.transcriptPath === file
            ? { ...snapshot, historyProfile: file }
            : snapshot,
        ),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
  });

  const readSnapshot = (
    thread: OrchestrationV2AppThread,
    providerThread: OrchestrationV2ProviderThread,
    nativeThreadId: string,
    workspaceRoot: string,
  ) =>
    provideHistoryServices(readSnapshotRaw(thread, providerThread, nativeThreadId, workspaceRoot));

  const syncedPathlessCache = new Map<
    ThreadId,
    { readonly providerThreadId: OrchestrationV2ProviderThread["id"]; readonly syncedAtMs: number }
  >();

  const reconcile = Effect.fn("NativeBoundThreadSync.reconcile")(function* (threadId: ThreadId) {
    const binding = yield* orchestrator.getThreadRecords(threadId, ["providerThreads", "runs"], {
      runStatuses: [...ACTIVE_RUN_STATUSES],
    });
    if (
      binding.thread.deletedAt ||
      binding.thread.nativeDeletionPending ||
      binding.runs.length ||
      !binding.thread.activeProviderThreadId
    ) {
      return;
    }
    const provider = binding.providerThreads.find(
      (r) => r.id === binding.thread.activeProviderThreadId,
    );
    const nativeId = provider?.nativeThreadRef?.nativeId;
    if (
      !provider ||
      !nativeId ||
      provider.nativeThreadRef?.strength !== "strong" ||
      provider.appThreadId !== threadId
    ) {
      return;
    }
    if (
      (provider.driver === "antigravity" ||
        provider.driver === "acpRegistry" ||
        provider.driver === "codex") &&
      binding.thread.historyOrigin !== "v1_import"
    ) {
      return;
    }
    const project = yield* projects.getById(binding.thread.projectId);
    if (Option.isNone(project)) return;
    const snapshot = yield* readSnapshotRaw(
      binding.thread,
      provider,
      nativeId,
      project.value.workspaceRoot,
    );
    const reasoning = new Set(snapshot.reasoningMessageIds);
    const toolsByMessage = Map.groupBy(snapshot.historyTools ?? [], (tool) => tool.afterMessageId);
    const rows = snapshot.messages.filter(
      (m) => (m.role === "user" || m.role === "assistant") && m.text.trim(),
    );

    yield* threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        const current = yield* orchestrator.getThreadRecords(threadId, [
          "runs",
          "messages",
          "providerThreads",
          "providerTurns",
          "attempts",
        ]);
        const liveProvider = current.providerThreads.find((r) => r.id === provider.id);
        if (
          current.thread.deletedAt ||
          current.thread.nativeDeletionPending ||
          current.thread.activeProviderThreadId !== provider.id ||
          !DateTime.Equivalence(current.thread.updatedAt, binding.thread.updatedAt) ||
          liveProvider?.nativeThreadRef?.nativeId !== nativeId ||
          current.runs.some((r) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(r.status))
        ) {
          return;
        }
        const rewinds = yield* sql<{
          status: string;
        }>`SELECT status FROM orchestration_v2_effect_outbox
          WHERE thread_id=${threadId} AND effect_type='provider-thread.rollback'
            AND status IN ('pending','running','failed') AND json_extract(payload_json,'$.providerThreadId')=${provider.id}
          ORDER BY (status='failed') ASC LIMIT 1`;
        if (rewinds[0] && (rewinds[0].status !== "failed" || snapshot.historyMissing)) return;
        const known = liveProvider.nativeMetadata?.observedHistory;
        if (
          known?.nativeId === nativeId &&
          snapshot.historyProfile &&
          known.profile !== snapshot.historyProfile
        )
          return;

        if (snapshot.historyMissing) {
          if (
            !known ||
            known.nativeId !== nativeId ||
            known.profile !== snapshot.historyProfile ||
            current.providerThreads.some(
              (p) =>
                p.nativeThreadRef?.nativeId &&
                (p.nativeThreadRef.nativeId !== nativeId ||
                  p.providerInstanceId !== provider.providerInstanceId),
            ) ||
            current.attempts.some(
              (a) =>
                a.nativeThreadId &&
                (a.nativeThreadId !== nativeId ||
                  a.providerInstanceId !== provider.providerInstanceId),
            )
          ) {
            return;
          }
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          if (
            !(yield* fs.exists(path.dirname(known.path))) ||
            (yield* fs.exists(known.path)) ||
            (yield* fs.exists(known.path + ".zst"))
          ) {
            return;
          }
          const projection = yield* projections.getThreadRecords(threadId, [
            "providerThreads",
            "providerSessions",
            "runs",
            "attempts",
            "nodes",
            "subagents",
            "runtimeRequests",
          ]);
          const command = {
            type: "thread.delete" as const,
            threadId,
            commandId: CommandId.make(`native-deleted:${threadId}:${provider.id}:${nativeId}`),
          };
          const now = yield* DateTime.now;
          const plan = yield* planThreadDeletion({
            command,
            projection,
            idAllocator,
            now,
            confirmed: new Set([`${provider.providerInstanceId}\0${nativeId}`]),
            attachmentIds: yield* projections.getThreadAttachmentIds(threadId),
          });
          yield* eventSink.commitCommand({
            commandId: command.commandId,
            commandType: command.type,
            threadId,
            acceptedAt: now,
            ...plan,
          });
          return;
        }

        const head = snapshot.retainedHistoryIds
          ? snapshot.retainedHistoryIds.at(-1)
          : known?.nativeId === nativeId && known.profile === snapshot.historyProfile
            ? known.head
            : undefined;
        const rolledBack = new Set<RunId>();
        const mirrored: OrchestrationV2DomainEvent[] = [];
        if (
          known?.head &&
          known.nativeId === nativeId &&
          known.profile === snapshot.historyProfile &&
          snapshot.retainedHistoryIds &&
          !snapshot.retainedHistoryIds.includes(known.head)
        ) {
          const retained = new Set(snapshot.retainedHistoryIds);
          const attempts = new Map(current.attempts.map((a) => [a.id, a]));
          const turns = new Map(current.providerTurns.map((t) => [t.id, t]));
          const candidates = current.runs
            .filter((r) => r.status !== "rolled_back")
            .toSorted((a, b) => b.ordinal - a.ordinal);
          for (const run of candidates) {
            if (run.providerThreadId !== provider.id || !run.activeAttemptId) break;
            const turn = turns.get(
              attempts.get(run.activeAttemptId)?.providerTurnId ?? ("" as never),
            );
            const cursor = turn?.nativeTurnRef?.nativeId;
            if (
              !cursor ||
              (turn.nativeThreadRef?.nativeId && turn.nativeThreadRef.nativeId !== nativeId) ||
              retained.has(cursor) ||
              (!rolledBack.size && cursor !== known.head)
            ) {
              break;
            }
            rolledBack.add(run.id);
            mirrored.push({
              type: "run.updated",
              threadId,
              runId: run.id,
              providerInstanceId: provider.providerInstanceId,
              id: yield* idAllocator.allocate.event({ threadId }),
              occurredAt: yield* DateTime.now,
              payload: { ...run, status: "rolled_back" },
            });
          }
          if (rolledBack.size) {
            const old = yield* projections.getThreadRecords(threadId, ["nodes", "checkpoints"], {
              nodeIds: candidates.flatMap((r) =>
                rolledBack.has(r.id) && r.rootNodeId ? [r.rootNodeId] : [],
              ),
            });
            for (const node of old.nodes) {
              if (node.runId && rolledBack.has(node.runId)) {
                mirrored.push({
                  type: "node.updated",
                  threadId,
                  runId: node.runId,
                  nodeId: node.id,
                  id: yield* idAllocator.allocate.event({ threadId }),
                  occurredAt: yield* DateTime.now,
                  payload: { ...node, status: "rolled_back" },
                });
              }
            }
            for (const check of old.checkpoints) {
              if (check.runId && rolledBack.has(check.runId)) {
                mirrored.push({
                  type: "checkpoint.captured",
                  threadId,
                  runId: check.runId,
                  nodeId: check.nodeId,
                  id: yield* idAllocator.allocate.event({ threadId }),
                  occurredAt: yield* DateTime.now,
                  payload: { ...check, status: "stale" },
                });
              }
            }
          }
        }
        if (
          snapshot.historyProfile &&
          snapshot.transcriptPath &&
          (known?.nativeId !== nativeId ||
            known.profile !== snapshot.historyProfile ||
            known.path !== snapshot.transcriptPath ||
            known.head !== head)
        ) {
          mirrored.push({
            type: "provider-thread.updated",
            id: yield* idAllocator.allocate.event({ threadId }),
            threadId,
            providerInstanceId: provider.providerInstanceId,
            driver: provider.driver,
            occurredAt: yield* DateTime.now,
            payload: {
              ...liveProvider,
              updatedAt: current.thread.updatedAt,
              ...(rolledBack.size
                ? {
                    nativeConversationHeadRef: head
                      ? { driver: provider.driver, nativeId: head, strength: "strong" as const }
                      : null,
                  }
                : {}),
              nativeMetadata: {
                ...liveProvider.nativeMetadata,
                observedHistory: {
                  nativeId,
                  profile: snapshot.historyProfile,
                  path: snapshot.transcriptPath,
                  ...(head ? { head } : {}),
                },
              },
            },
          });
        }
        if (mirrored.length) yield* eventSink.write({ events: mirrored });

        const active = new Set(
          current.runs
            .filter(
              (r) =>
                r.status !== "rolled_back" &&
                !rolledBack.has(r.id) &&
                r.providerThreadId === provider.id,
            )
            .map((r) => r.id),
        );
        const visible = current.messages.filter(
          (m) =>
            (m.runId ? active.has(m.runId) : current.thread.historyOrigin === "v1_import") &&
            (m.role === "user" || m.role === "assistant") &&
            !m.notification &&
            !m.streaming &&
            m.text.trim(),
        );
        const tail = visible.slice(-4);
        const plain = rows
          .map((m, index) => ({ m, index }))
          .filter(({ m }) => !reasoning.has(m.id));
        const last = tail.at(-1);
        const existing = new Map<MessageId, { messageId?: MessageId; itemId: TurnItemId }>();
        let truncationNotice:
          | Extract<OrchestrationV2TurnItem, { type: "system_notice" }>
          | undefined;

        if (
          !current.runs.length &&
          visible.length &&
          current.thread.historyOrigin === "v1_import" &&
          snapshot.nativeCursorByMessage?.size &&
          rows[0]?.role === "user" &&
          visible.every((m) => m.attachments.length === 0)
        ) {
          const matched = matchImportedMessages(
            visible,
            plain.map(({ m }) => m),
          );
          const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
          const byMessage = new Map(
            turnItems.flatMap((item) =>
              item.type === "assistant_message" || item.type === "user_message"
                ? [[item.messageId, item.id] as const]
                : [],
            ),
          );
          const thoughts = turnItems.filter((item) => item.type === "reasoning");
          const nativeThoughts = rows.filter((m) => reasoning.has(m.id));
          if (
            matched &&
            visible.every((m) => byMessage.has(m.id)) &&
            thoughts.every((t, i) => nativeThoughts[i]?.text === t.text)
          ) {
            for (const [i, m] of visible.entries()) {
              existing.set(matched[i]!.id, { messageId: m.id, itemId: byMessage.get(m.id)! });
            }
            truncationNotice = turnItems.find(
              (item): item is Extract<OrchestrationV2TurnItem, { type: "system_notice" }> =>
                item.type === "system_notice" &&
                item.id === `${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`,
            );
            for (const [i, t] of thoughts.entries())
              existing.set(nativeThoughts[i]!.id, { itemId: t.id });
          }
        }

        let boundary =
          existing.size || !last
            ? -1
            : plain.find(
                ({ m }) =>
                  (m.text === last.text || snapshot.nativeCursorByMessage?.has(m.id)) &&
                  m.role === last.role &&
                  (last.id === m.id || last.id === `${threadId}:native:${provider.id}:${m.id}`),
              )?.index;
        if (boundary === undefined && last) {
          const anchors = plain.filter(
            (_, i) =>
              i >= tail.length - 1 &&
              tail.every((old, j) => {
                const c = plain[i - tail.length + 1 + j]!.m;
                return c.role === old.role && c.text === old.text;
              }),
          );
          if (anchors.length === 1) {
            boundary = anchors[0]!.index;
          } else {
            const run = current.runs.find((r) => r.id === last.runId);
            const attempt = run && current.attempts.find((a) => a.id === run.activeAttemptId);
            const cursor =
              attempt &&
              current.providerTurns.find(
                (t) => t.id === attempt.providerTurnId && t.providerThreadId === provider.id,
              )?.nativeTurnRef?.nativeId;
            const candidates = cursor
              ? plain.filter(
                  ({ m }) =>
                    m.role === last.role && snapshot.nativeCursorByMessage?.get(m.id) === cursor,
                )
              : [];
            if (candidates.length !== 1) return;
            boundary = candidates[0]!.index;
          }
        }

        const startIndex = (boundary ?? -1) + 1;
        const additions = rows.slice(startIndex);
        if (!additions.length) return;
        let ordinal = current.runs.reduce((n, r) => Math.max(n, r.ordinal), 0);
        const events: OrchestrationV2DomainEvent[] = [];
        let i = 0;
        while (i < additions.length && additions[i]!.role !== "user") i++;
        const continuation = additions.slice(0, i);
        if (last && continuation.some((m) => !reasoning.has(m.id))) {
          events.push(
            ...nativeMessageEvents(
              threadId,
              provider,
              last.runId,
              continuation,
              reasoning,
              startIndex,
              existing,
              toolsByMessage,
            ),
          );
        }
        for (; i < additions.length;) {
          const start = i++;
          while (i < additions.length && additions[i]!.role !== "user") i++;
          const turn = additions.slice(start, i);
          if (!turn.some((m) => m.role === "assistant" && !reasoning.has(m.id))) break;
          const first = turn[0]!;
          const runId = RunId.make(`native-history:${threadId}:${provider.id}:${first.id}`);
          if (current.runs.some((r) => r.id === runId)) return;
          events.push(
            ...(yield* nativeRunEvents({
              thread: current.thread,
              provider,
              nativeId,
              nativeCursor: snapshot.nativeCursorByMessage?.get(turn.at(-1)!.id),
              ordinal: ++ordinal,
              runId,
              turn,
              userMessageId:
                existing.get(first.id)?.messageId ??
                MessageId.make(`${threadId}:native:${provider.id}:${first.id}`),
              cwd: current.thread.worktreePath ?? project.value.workspaceRoot,
              idAllocator,
            })),
            ...nativeMessageEvents(
              threadId,
              provider,
              runId,
              turn,
              reasoning,
              0,
              existing,
              toolsByMessage,
            ),
          );
        }
        if (
          events.length &&
          truncationNotice &&
          i === additions.length &&
          additions.at(-1)?.role === "assistant"
        ) {
          const at = yield* DateTime.now;
          events.push({
            type: "turn-item.updated",
            id: yield* idAllocator.allocate.event({ threadId }),
            threadId,
            occurredAt: at,
            payload: {
              ...truncationNotice,
              updatedAt: at,
              message: "Earlier messages were restored from the native session.",
            },
          });
        }
        if (events.length) yield* eventSink.write({ events });
      }),
    );

    if (snapshot.transcriptPath) {
      syncedPathlessCache.delete(threadId);
    } else {
      syncedPathlessCache.set(threadId, {
        providerThreadId: provider.id,
        syncedAtMs: yield* Clock.currentTimeMillis,
      });
    }
    return snapshot.transcriptPath;
  });

  const reads = new Map<
    ThreadId,
    Deferred.Deferred<string | undefined, Effect.Error<ReturnType<typeof reconcile>>>
  >();
  const syncBoundThread = Effect.fn("NativeBoundThreadSync.syncBoundThread")((threadId: ThreadId) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const current = reads.get(threadId);
        if (current) return yield* restore(Deferred.await(current));
        const deferred = Deferred.makeUnsafe<
          string | undefined,
          Effect.Error<ReturnType<typeof reconcile>>
        >();
        reads.set(threadId, deferred);
        const result = yield* Effect.exit(restore(provideHistoryServices(reconcile(threadId))));
        reads.delete(threadId);
        yield* Deferred.done(deferred, result);
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
        return result.value;
      }),
    ),
  );

  const watchers = new Map<ThreadId, { references: number; stop: () => Effect.Effect<void> }>();
  const syncedTranscriptCache = new Map<
    ThreadId,
    { readonly path: string; readonly fingerprint: string }
  >();
  const watchNamesForPath = (name: string) =>
    new Set([name, ...(name.endsWith(".db") ? [name + "-wal", name + "-journal"] : [])]);

  const followBoundThread = Effect.fn("NativeBoundThreadSync.followBoundThread")(function* (
    threadId: ThreadId,
  ) {
    const running = watchers.get(threadId);
    const release = () =>
      Effect.suspend(() => {
        const watcher = watchers.get(threadId);
        if (!watcher || --watcher.references > 0) return Effect.void;
        watchers.delete(threadId);
        return watcher.stop();
      });
    if (running) {
      running.references++;
      yield* Effect.addFinalizer(release);
      return;
    }
    const fs = Option.getOrElse(
      yield* Effect.serviceOption(FileSystem.FileSystem),
      () => defaultFs,
    );
    const pathsService = Option.getOrElse(
      yield* Effect.serviceOption(Path.Path),
      () => defaultPath,
    );
    const scope = yield* Scope.make();
    watchers.set(threadId, { references: 1, stop: () => Scope.close(scope, Exit.void) });
    yield* Effect.addFinalizer(release);
    const sync = syncBoundThread(threadId).pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Could not reconcile native thread history", { threadId, cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    const follow = Effect.gen(function* () {
      const runtime = yield* runtimes.getByThreadId({ threadId });
      const paths = Option.flatMap(runtime, (r) =>
        AgentSessionScanner.decodeImportedTranscriptPayload(r.runtimePayload),
      ).pipe(
        Option.map((p) => [...new Set(p.importedTranscripts?.map((s) => s.filePath))]),
        Option.getOrElse((): string[] => []),
      );
      const watched = new Set<string>();
      const watchSpecs = new Map<
        string,
        { readonly dir: string; readonly names: ReadonlySet<string> }
      >();
      const lastFingerprintByPath = new Map<string, string>();
      let syncInFlight = 0;

      const fingerprintFor = (dir: string, names: ReadonlySet<string>) =>
        Effect.forEach([...names].toSorted(), (entry) =>
          fs.stat(pathsService.join(dir, entry)).pipe(
            Effect.map((info) => {
              const size = Number(info.size);
              if (size === 0 && (entry.endsWith("-wal") || entry.endsWith("-journal"))) return null;
              const mtime = Option.getOrElse(
                Option.map(info.mtime, (d) => d.getTime()),
                () => 0,
              );
              return `${entry}:${size}:${mtime}`;
            }),
            Effect.orElseSucceed(() => null),
          ),
        ).pipe(Effect.map((parts) => parts.filter((p): p is string => p !== null).join("|")));

      const recordSyncedPath = (path: string) =>
        fingerprintFor(
          pathsService.dirname(path),
          watchNamesForPath(pathsService.basename(path)),
        ).pipe(
          Effect.tap((fingerprint) =>
            Effect.sync(() => {
              lastFingerprintByPath.set(path, fingerprint);
              if (fingerprint.length > 0)
                syncedTranscriptCache.set(threadId, { path, fingerprint });
            }),
          ),
        );

      const refreshFingerprints = Effect.forEach([...watchSpecs.keys()], recordSyncedPath, {
        discard: true,
      });
      const runSync = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          syncInFlight += 1;
          return yield* restore(sync).pipe(
            Effect.tap((syncedPath) => (syncedPath ? recordSyncedPath(syncedPath) : Effect.void)),
            Effect.ensuring(
              refreshFingerprints.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    syncInFlight -= 1;
                  }),
                ),
              ),
            ),
          );
        }),
      );

      const watch = Effect.fn("NativeBoundThreadSync.watchTranscript")(function* (path: string) {
        if (watched.has(path)) return;
        watched.add(path);
        const dir = pathsService.dirname(path);
        const watchNames = watchNamesForPath(pathsService.basename(path));
        watchSpecs.set(path, { dir, names: watchNames });
        const initialFingerprint = yield* fingerprintFor(dir, watchNames);
        lastFingerprintByPath.set(path, initialFingerprint);
        if (initialFingerprint.length > 0)
          syncedTranscriptCache.set(threadId, { path, fingerprint: initialFingerprint });
        yield* fs.watch(dir).pipe(
          Stream.filter(
            (event) => syncInFlight === 0 && watchNames.has(pathsService.basename(event.path)),
          ),
          Stream.debounce("750 millis"),
          Stream.runForEach(() =>
            Effect.gen(function* () {
              if ((yield* fingerprintFor(dir, watchNames)) === lastFingerprintByPath.get(path))
                return;
              yield* runSync;
            }),
          ),
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() => {
              watched.delete(path);
              watchSpecs.delete(path);
              lastFingerprintByPath.delete(path);
            }),
          ),
          Effect.forkIn(scope),
        );
      });

      for (const path of paths) yield* watch(path);
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      let watchedProvider: OrchestrationV2ProviderThread["id"] | null = null;
      let pathlessProvider: OrchestrationV2ProviderThread["id"] | null = null;
      yield* eventSink.stream({ threadId, afterSequence, eventType: "run.updated" }).pipe(
        Stream.runForEach(({ event }) =>
          Effect.gen(function* () {
            if (
              event.type !== "run.updated" ||
              !["completed", "failed", "cancelled"].includes(event.payload.status) ||
              event.payload.providerThreadId === pathlessProvider
            ) {
              return;
            }
            if (event.payload.providerThreadId === watchedProvider && watched.size > 0) {
              yield* refreshFingerprints;
              return;
            }
            const path = yield* runSync;
            if (path) {
              yield* watch(path);
              watchedProvider = event.payload.providerThreadId;
              pathlessProvider = null;
            } else if (
              syncedPathlessCache.get(threadId)?.providerThreadId === event.payload.providerThreadId
            ) {
              pathlessProvider = event.payload.providerThreadId;
            }
          }),
        ),
        Effect.ignore,
        Effect.forkIn(scope),
      );

      const cached = syncedTranscriptCache.get(threadId);
      if (cached) {
        const fp = yield* fingerprintFor(
          pathsService.dirname(cached.path),
          watchNamesForPath(pathsService.basename(cached.path)),
        );
        if (fp.length > 0 && fp === cached.fingerprint) {
          yield* watch(cached.path);
          return;
        }
      }
      const pathlessCached = syncedPathlessCache.get(threadId);
      if (pathlessCached) {
        const [nowMs, activeProviderId] = yield* Effect.all([
          Clock.currentTimeMillis,
          orchestrator.getThreadRecords(threadId, [], {}).pipe(
            Effect.map((r) => r.thread.activeProviderThreadId),
            Effect.orElseSucceed(() => null),
          ),
        ]);
        if (
          activeProviderId === pathlessCached.providerThreadId &&
          nowMs - pathlessCached.syncedAtMs < PATHLESS_SYNC_COOLDOWN_MS
        ) {
          pathlessProvider = activeProviderId;
          return;
        }
      }
      const nativePath = yield* runSync;
      if (nativePath) yield* watch(nativePath);
      else {
        const syncedPathless = syncedPathlessCache.get(threadId);
        if (syncedPathless) pathlessProvider = syncedPathless.providerThreadId;
      }
    });
    yield* follow.pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Native history watcher failed", { threadId, cause }),
      ),
      Effect.forkIn(scope),
    );
  });

  return { readSnapshot, syncBoundThread, followBoundThread };
});
