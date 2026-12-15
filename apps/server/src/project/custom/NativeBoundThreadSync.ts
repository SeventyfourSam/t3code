/**
 * Reconciles bound T3 threads against external native CLI transcripts, mirroring new turns, native rollbacks, and native deletions.
 * Constructed by `project/AgentSessionImporter.ts`; reports non-Claude history cold starts and honors circuit breakers via `TrafficMonitorHook.ts`.
 * Coordinates per-thread single-flight reads, ref-counted file watchers, and SQLite WAL/fingerprint suppression to prevent feedback loops.
 */
import * as C from "@t3tools/contracts";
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

const IMPORT_PREFIX = "agent-session-import:v2";
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";
const PATHLESS_COOLDOWN_MS = 5 * 60_000;
const ACTIVE_RUN_STATUSES = ["preparing", "starting", "running", "waiting", "queued"] as const;
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
// Non-import threads on these drivers never cold-start for native history sync; only `v1_import` threads reconcile them.
const SKIP_NON_IMPORT_DRIVERS = new Set(["antigravity", "acpRegistry", "codex"]);

function nativeMessageEvents(
  threadId: C.ThreadId,
  provider: C.OrchestrationV2ProviderThread,
  runId: C.RunId | null,
  messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>,
  reasoning: ReadonlySet<C.MessageId>,
  startIndex = 0,
  existing = new Map<C.MessageId, { messageId?: C.MessageId; itemId: C.TurnItemId }>(),
  toolsByMessage: ReadonlyMap<C.MessageId, ReadonlyArray<ProviderHistoryTool>> = new Map(),
): C.OrchestrationV2DomainEvent[] {
  let index = startIndex;
  const turnEv = (
    id: C.EventId,
    occurredAt: DateTime.Utc,
    payload: C.OrchestrationV2TurnItem,
  ): C.OrchestrationV2DomainEvent => ({
    id,
    type: "turn-item.updated",
    threadId,
    occurredAt,
    payload,
  });
  const base = (
    id: C.TurnItemId,
    ordinal: number,
    startedAt: DateTime.Utc,
    completedAt: DateTime.Utc,
  ) => ({
    id,
    threadId,
    runId,
    nodeId: null,
    providerThreadId: provider.id,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt,
    completedAt,
    updatedAt: completedAt,
  });

  return messages.flatMap((msg) => {
    const idx = index++;
    const suffix = `native:${provider.id}:${msg.id}`;
    const ex = existing.get(msg.id);
    const messageId = ex?.messageId ?? C.MessageId.make(`${threadId}:${suffix}`);
    const itemId =
      ex?.itemId ?? C.TurnItemId.make(`${IMPORT_PREFIX}:turn-item:${threadId}:${suffix}`);
    const at = msg.createdAt;
    const itemEventId = C.EventId.make(ex ? `adopt:${runId}:${itemId}` : itemId);
    const common = base(itemId, idx + 1, at, at);
    const events: C.OrchestrationV2DomainEvent[] = [];

    if (reasoning.has(msg.id)) {
      events.push(
        turnEv(itemEventId, at, { ...common, type: "reasoning", text: msg.text, streaming: false }),
      );
    } else {
      const role = msg.role === "user" ? ("user" as const) : ("assistant" as const);
      events.push(
        {
          id: C.EventId.make(
            `${ex ? `adopt:${runId}` : IMPORT_PREFIX}:message:${threadId}:${suffix}`,
          ),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            createdBy: role === "user" ? "user" : "agent",
            creationSource: "server",
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role,
            text: msg.text,
            attachments: [],
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
        turnEv(
          itemEventId,
          at,
          role === "user"
            ? {
                ...common,
                createdBy: "user",
                creationSource: "server",
                type: "user_message",
                messageId,
                inputIntent: "turn_start",
                text: msg.text,
                attachments: [],
              }
            : { ...common, type: "assistant_message", messageId, text: msg.text, streaming: false },
        ),
      );
    }
    for (const tool of toolsByMessage.get(msg.id) ?? []) {
      const id = C.TurnItemId.make(`${threadId}:native:${provider.id}:tool:${tool.nativeId}`);
      events.push(
        turnEv(C.EventId.make(id), msg.updatedAt, {
          ...base(id, ++index, msg.createdAt, msg.updatedAt),
          nativeItemRef: { driver: provider.driver, nativeId: tool.nativeId, strength: "strong" },
          status: tool.status,
          ...tool.detail,
        }),
      );
    }
    return events;
  });
}

const watchNames = (name: string) =>
  new Set([name, ...(name.endsWith(".db") ? [`${name}-wal`, `${name}-journal`] : [])]);

export const makeNativeBoundThreadSync = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

  const [digestOpt, fsOpt, pathOpt] = yield* Effect.all([
    Effect.serviceOption(Digest.Digest),
    Effect.serviceOption(FileSystem.FileSystem),
    Effect.serviceOption(Path.Path),
  ]);
  const fb =
    Option.isNone(digestOpt) || Option.isNone(fsOpt) || Option.isNone(pathOpt)
      ? yield* Effect.all({
          digest: Digest.Digest,
          fs: FileSystem.FileSystem,
          path: Path.Path,
        }).pipe(Effect.provide(Layer.merge(NodeCrypto.layerDigest, NodeServices.layer)))
      : null;
  const digest = Option.getOrElse(digestOpt, () => fb!.digest);
  const defaultFs = Option.getOrElse(fsOpt, () => fb!.fs);
  const defaultPath = Option.getOrElse(pathOpt, () => fb!.path);
  const provideHistory = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
    eff.pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(FileSystem.FileSystem, defaultFs),
      Effect.provideService(Path.Path, defaultPath),
    );

  const readSnapshotRaw = Effect.fn("NativeBoundThreadSync.readSnapshot")(function* (
    thread: C.OrchestrationV2AppThread,
    pt: C.OrchestrationV2ProviderThread,
    nativeId: string,
    root: string,
  ) {
    const sid = yield* idAllocator.allocate.providerSession({
      providerInstanceId: pt.providerInstanceId,
      threadId: thread.id,
    });
    const adapter = yield* registry.get(pt.providerInstanceId);
    const hf = adapter.historyFilesFor?.(nativeId);
    const file = hf?.transcript;
    const known = pt.nativeMetadata?.observedHistory;
    const emptySnap = (
      extra?: Partial<ProviderAdapterThreadSnapshot>,
    ): ProviderAdapterThreadSnapshot => ({
      providerThread: pt,
      messages: [],
      runtimeRequests: [],
      ...extra,
    });
    // Fast-path deleted transcripts via `fs.exists` (and companions) without spawning a provider session; honor tripped circuit breakers.
    if (file && known?.nativeId === nativeId && known.path === file && known.profile === file) {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(file))) {
        const comps = yield* Effect.forEach(hf?.companions ?? [], (p) => fs.exists(p));
        return emptySnap({
          historyProfile: file,
          ...(comps.some(Boolean) ? {} : { historyMissing: true }),
        });
      }
    }
    if (isTrafficThreadCircuitTripped(thread.id))
      return emptySnap(file ? { historyProfile: file } : undefined);
    const startMs = yield* Clock.currentTimeMillis;
    const ver = pt.nativeMetadata?.itemIdentityVersion;
    return yield* adapter
      .openSession({
        threadId: thread.id,
        providerSessionId: sid,
        modelSelection: { ...thread.modelSelection, instanceId: pt.providerInstanceId },
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? root,
        },
        initialNativeThreadId: nativeId,
        readHistoryOnly: true,
        ...(ver === undefined ? {} : { initialProviderItemIdentityVersion: ver }),
      })
      .pipe(
        Effect.flatMap((s) => s.readThreadSnapshot({ providerThread: pt })),
        Effect.tap(() =>
          pt.driver === "claudeAgent"
            ? Effect.void
            : Clock.currentTimeMillis.pipe(
                Effect.tap((now) =>
                  Effect.sync(() =>
                    reportTrafficColdStart({
                      provider: pt.driver,
                      reason: "history_sync",
                      threadId: thread.id,
                      durationMs: Math.max(0, now - startMs),
                      detail: nativeId,
                    }),
                  ),
                ),
              ),
        ),
        Effect.map((s) => (file && s.transcriptPath === file ? { ...s, historyProfile: file } : s)),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
  });

  const readSnapshot = (...args: Parameters<typeof readSnapshotRaw>) =>
    provideHistory(readSnapshotRaw(...args));
  const syncedPathless = new Map<
    C.ThreadId,
    {
      readonly providerThreadId: C.OrchestrationV2ProviderThread["id"];
      readonly syncedAtMs: number;
    }
  >();

  const reconcile = Effect.fn("NativeBoundThreadSync.reconcile")(function* (threadId: C.ThreadId) {
    const binding = yield* orchestrator.getThreadRecords(threadId, ["providerThreads", "runs"], {
      runStatuses: [...ACTIVE_RUN_STATUSES],
    });
    if (
      binding.thread.deletedAt ||
      binding.thread.nativeDeletionPending ||
      binding.runs.length ||
      !binding.thread.activeProviderThreadId
    )
      return;
    const pt = binding.providerThreads.find((r) => r.id === binding.thread.activeProviderThreadId);
    const nativeId = pt?.nativeThreadRef?.nativeId;
    if (
      !pt ||
      !nativeId ||
      pt.nativeThreadRef?.strength !== "strong" ||
      pt.appThreadId !== threadId ||
      (SKIP_NON_IMPORT_DRIVERS.has(pt.driver) && binding.thread.historyOrigin !== "v1_import")
    )
      return;
    const project = yield* projects.getById(binding.thread.projectId);
    if (Option.isNone(project)) return;
    const snap = yield* readSnapshotRaw(binding.thread, pt, nativeId, project.value.workspaceRoot);

    yield* threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        const cur = yield* orchestrator.getThreadRecords(threadId, [
          "runs",
          "messages",
          "providerThreads",
          "providerTurns",
          "attempts",
        ]);
        const livePt = cur.providerThreads.find((r) => r.id === pt.id);
        if (
          cur.thread.deletedAt ||
          cur.thread.nativeDeletionPending ||
          cur.thread.activeProviderThreadId !== pt.id ||
          !DateTime.Equivalence(cur.thread.updatedAt, binding.thread.updatedAt) ||
          livePt?.nativeThreadRef?.nativeId !== nativeId ||
          cur.runs.some((r) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(r.status))
        )
          return;
        // Abort if T3 has an in-flight rollback outbox job for this provider thread so sync never races local rollbacks.
        const rewinds = yield* sql<{
          status: string;
        }>`SELECT status FROM orchestration_v2_effect_outbox
          WHERE thread_id=${threadId} AND effect_type='provider-thread.rollback'
            AND status IN ('pending','running','failed') AND json_extract(payload_json,'$.providerThreadId')=${pt.id}
          ORDER BY (status='failed') ASC LIMIT 1`;
        if (rewinds[0] && (rewinds[0].status !== "failed" || snap.historyMissing)) return;
        const known = livePt.nativeMetadata?.observedHistory;
        const sameProf = known?.nativeId === nativeId && known.profile === snap.historyProfile;
        if (known?.nativeId === nativeId && snap.historyProfile && !sameProf) return;

        // Only auto-delete the thread if the native transcript (and `.zst` archive) vanished while its parent dir still exists and no other origin is attached.
        if (snap.historyMissing) {
          const sameOrig = (nid: string | null | undefined, inst: string) =>
            !nid || (nid === nativeId && inst === pt.providerInstanceId);
          if (
            !known ||
            !sameProf ||
            cur.providerThreads.some(
              (p) => !sameOrig(p.nativeThreadRef?.nativeId, p.providerInstanceId),
            ) ||
            cur.attempts.some((a) => !sameOrig(a.nativeThreadId, a.providerInstanceId))
          )
            return;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          if (
            !(yield* fs.exists(path.dirname(known.path))) ||
            (yield* fs.exists(known.path)) ||
            (yield* fs.exists(known.path + ".zst"))
          )
            return;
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
            commandId: C.CommandId.make(`native-deleted:${threadId}:${pt.id}:${nativeId}`),
          };
          const now = yield* DateTime.now;
          const plan = yield* planThreadDeletion({
            command,
            projection,
            idAllocator,
            now,
            confirmed: new Set([`${pt.providerInstanceId}\0${nativeId}`]),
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

        const head = snap.retainedHistoryIds
          ? snap.retainedHistoryIds.at(-1)
          : sameProf
            ? known?.head
            : undefined;
        const rolledBack = new Set<C.RunId>();
        const mirrored: C.OrchestrationV2DomainEvent[] = [];
        const stamp = Effect.fnUntraced(function* () {
          return {
            id: yield* idAllocator.allocate.event({ threadId }),
            occurredAt: yield* DateTime.now,
            threadId,
          };
        });

        // Mirror external native rollbacks by walking runs backward from `known.head` while their turn cursors are absent from `retainedHistoryIds`.
        if (
          known?.head &&
          sameProf &&
          snap.retainedHistoryIds &&
          !snap.retainedHistoryIds.includes(known.head)
        ) {
          const retained = new Set(snap.retainedHistoryIds);
          const atts = new Map(cur.attempts.map((a) => [a.id, a]));
          const turns = new Map(cur.providerTurns.map((t) => [t.id, t]));
          const cands = cur.runs
            .filter((r) => r.status !== "rolled_back")
            .toSorted((a, b) => b.ordinal - a.ordinal);
          for (const run of cands) {
            if (run.providerThreadId !== pt.id || !run.activeAttemptId) break;
            const turn = turns.get(atts.get(run.activeAttemptId)?.providerTurnId ?? ("" as never));
            const cursor = turn?.nativeTurnRef?.nativeId;
            if (
              !cursor ||
              (turn.nativeThreadRef?.nativeId && turn.nativeThreadRef.nativeId !== nativeId) ||
              retained.has(cursor) ||
              (!rolledBack.size && cursor !== known.head)
            )
              break;
            rolledBack.add(run.id);
            mirrored.push({
              ...(yield* stamp()),
              type: "run.updated",
              runId: run.id,
              providerInstanceId: pt.providerInstanceId,
              payload: { ...run, status: "rolled_back" },
            });
          }
          if (rolledBack.size) {
            const old = yield* projections.getThreadRecords(threadId, ["nodes", "checkpoints"], {
              nodeIds: cands.flatMap((r) =>
                rolledBack.has(r.id) && r.rootNodeId ? [r.rootNodeId] : [],
              ),
            });
            for (const n of old.nodes)
              if (n.runId && rolledBack.has(n.runId))
                mirrored.push({
                  ...(yield* stamp()),
                  type: "node.updated",
                  runId: n.runId,
                  nodeId: n.id,
                  payload: { ...n, status: "rolled_back" },
                });
            for (const c of old.checkpoints)
              if (c.runId && rolledBack.has(c.runId))
                mirrored.push({
                  ...(yield* stamp()),
                  type: "checkpoint.captured",
                  runId: c.runId,
                  nodeId: c.nodeId,
                  payload: { ...c, status: "stale" },
                });
          }
        }
        if (
          snap.historyProfile &&
          snap.transcriptPath &&
          (!sameProf || known?.path !== snap.transcriptPath || known.head !== head)
        ) {
          mirrored.push({
            ...(yield* stamp()),
            type: "provider-thread.updated",
            providerInstanceId: pt.providerInstanceId,
            driver: pt.driver,
            payload: {
              ...livePt,
              updatedAt: cur.thread.updatedAt,
              ...(rolledBack.size
                ? {
                    nativeConversationHeadRef: head
                      ? { driver: pt.driver, nativeId: head, strength: "strong" as const }
                      : null,
                  }
                : {}),
              nativeMetadata: {
                ...livePt.nativeMetadata,
                observedHistory: {
                  nativeId,
                  profile: snap.historyProfile,
                  path: snap.transcriptPath,
                  ...(head ? { head } : {}),
                },
              },
            },
          });
        }
        if (mirrored.length) yield* eventSink.write({ events: mirrored });

        const reasoning = new Set(snap.reasoningMessageIds);
        const toolsByMsg = Map.groupBy(snap.historyTools ?? [], (t) => t.afterMessageId);
        const rows = snap.messages.filter(
          (m) => (m.role === "user" || m.role === "assistant") && m.text.trim(),
        );
        const activeRuns = new Set(
          cur.runs
            .filter(
              (r) =>
                r.status !== "rolled_back" && !rolledBack.has(r.id) && r.providerThreadId === pt.id,
            )
            .map((r) => r.id),
        );
        const visible = cur.messages.filter(
          (m) =>
            (m.runId ? activeRuns.has(m.runId) : cur.thread.historyOrigin === "v1_import") &&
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
        const existing = new Map<C.MessageId, { messageId?: C.MessageId; itemId: C.TurnItemId }>();
        let truncNotice: Extract<C.OrchestrationV2TurnItem, { type: "system_notice" }> | undefined;

        // Adopt pre-existing `v1_import` messages and reasoning items in place when subsequence alignment is unambiguous.
        if (
          !cur.runs.length &&
          visible.length &&
          cur.thread.historyOrigin === "v1_import" &&
          snap.nativeCursorByMessage?.size &&
          rows[0]?.role === "user" &&
          visible.every((m) => !m.attachments.length)
        ) {
          const matched = matchImportedMessages(
            visible,
            plain.map(({ m }) => m),
          );
          const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
          const byMsg = new Map(
            turnItems.flatMap((it) =>
              it.type === "assistant_message" || it.type === "user_message"
                ? [[it.messageId, it.id] as const]
                : [],
            ),
          );
          const thoughts = turnItems.filter((it) => it.type === "reasoning");
          const nativeThoughts = rows.filter((m) => reasoning.has(m.id));
          if (
            matched &&
            visible.every((m) => byMsg.has(m.id)) &&
            thoughts.every((t, i) => nativeThoughts[i]?.text === t.text)
          ) {
            visible.forEach((m, i) =>
              existing.set(matched[i]!.id, { messageId: m.id, itemId: byMsg.get(m.id)! }),
            );
            thoughts.forEach((t, i) => existing.set(nativeThoughts[i]!.id, { itemId: t.id }));
            truncNotice = turnItems.find(
              (it): it is Extract<C.OrchestrationV2TurnItem, { type: "system_notice" }> =>
                it.type === "system_notice" &&
                it.id === `${IMPORT_PREFIX}:history-truncated:${threadId}`,
            );
          }
        }

        let boundary =
          existing.size || !last
            ? -1
            : plain.find(
                ({ m }) =>
                  (m.text === last.text || snap.nativeCursorByMessage?.has(m.id)) &&
                  m.role === last.role &&
                  (last.id === m.id || last.id === `${threadId}:native:${pt.id}:${m.id}`),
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
          if (anchors.length === 1) boundary = anchors[0]!.index;
          else {
            const run = cur.runs.find((r) => r.id === last.runId);
            const att = run && cur.attempts.find((a) => a.id === run.activeAttemptId);
            const cursor =
              att &&
              cur.providerTurns.find(
                (t) => t.id === att.providerTurnId && t.providerThreadId === pt.id,
              )?.nativeTurnRef?.nativeId;
            const cands = cursor
              ? plain.filter(
                  ({ m }) =>
                    m.role === last.role && snap.nativeCursorByMessage?.get(m.id) === cursor,
                )
              : [];
            if (cands.length !== 1) return;
            boundary = cands[0]!.index;
          }
        }

        const startIdx = (boundary ?? -1) + 1;
        const additions = rows.slice(startIdx);
        if (!additions.length) return;
        let ordinal = cur.runs.reduce((n, r) => Math.max(n, r.ordinal), 0);
        const events: C.OrchestrationV2DomainEvent[] = [];
        let i = 0;
        while (i < additions.length && additions[i]!.role !== "user") i++;
        const cont = additions.slice(0, i);
        if (last && cont.some((m) => !reasoning.has(m.id)))
          events.push(
            ...nativeMessageEvents(
              threadId,
              pt,
              last.runId,
              cont,
              reasoning,
              startIdx,
              existing,
              toolsByMsg,
            ),
          );
        while (i < additions.length) {
          const start = i++;
          while (i < additions.length && additions[i]!.role !== "user") i++;
          const turn = additions.slice(start, i);
          if (!turn.some((m) => m.role === "assistant" && !reasoning.has(m.id))) break;
          const first = turn[0]!;
          const runId = C.RunId.make(`native-history:${threadId}:${pt.id}:${first.id}`);
          if (cur.runs.some((r) => r.id === runId)) return;
          const uId =
            existing.get(first.id)?.messageId ??
            C.MessageId.make(`${threadId}:native:${pt.id}:${first.id}`);
          const cwd = cur.thread.worktreePath ?? project.value.workspaceRoot;
          const curId = snap.nativeCursorByMessage?.get(turn.at(-1)!.id);
          events.push(
            ...(yield* nativeRunEvents(
              cur.thread,
              pt,
              nativeId,
              curId,
              runId,
              uId,
              ++ordinal,
              turn,
              cwd,
              idAllocator,
            )),
            ...nativeMessageEvents(threadId, pt, runId, turn, reasoning, 0, existing, toolsByMsg),
          );
        }
        if (
          events.length &&
          truncNotice &&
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
              ...truncNotice,
              updatedAt: at,
              message: "Earlier messages were restored from the native session.",
            },
          });
        }
        if (events.length) yield* eventSink.write({ events });
      }),
    );

    if (snap.transcriptPath) syncedPathless.delete(threadId);
    else
      syncedPathless.set(threadId, {
        providerThreadId: pt.id,
        syncedAtMs: yield* Clock.currentTimeMillis,
      });
    return snap.transcriptPath;
  });

  type SyncDef = Deferred.Deferred<string | undefined, Effect.Error<ReturnType<typeof reconcile>>>;
  const reads = new Map<C.ThreadId, SyncDef>();
  // Single-flight per thread via `Deferred` under `uninterruptibleMask` so concurrent callers share one read without stranding waiters.
  const syncBoundThread = Effect.fn("NativeBoundThreadSync.syncBoundThread")(
    (threadId: C.ThreadId) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const cur = reads.get(threadId);
          if (cur) return yield* restore(Deferred.await(cur));
          const d = Deferred.makeUnsafe<
            string | undefined,
            Effect.Error<ReturnType<typeof reconcile>>
          >();
          reads.set(threadId, d);
          const res = yield* Effect.exit(restore(provideHistory(reconcile(threadId))));
          reads.delete(threadId);
          yield* Deferred.done(d, res);
          return Exit.isFailure(res) ? yield* Effect.failCause(res.cause) : res.value;
        }),
      ),
  );

  const watchers = new Map<C.ThreadId, { refs: number; stop: () => Effect.Effect<void> }>();
  const syncedCache = new Map<C.ThreadId, { readonly path: string; readonly fp: string }>();

  const followBoundThread = Effect.fn("NativeBoundThreadSync.followBoundThread")(function* (
    threadId: C.ThreadId,
  ) {
    const release = () =>
      Effect.suspend(() => {
        const w = watchers.get(threadId);
        if (!w || --w.refs > 0) return Effect.void;
        watchers.delete(threadId);
        return w.stop();
      });
    const running = watchers.get(threadId);
    if (running) {
      running.refs++;
      return yield* Effect.addFinalizer(release);
    }
    const fs = Option.getOrElse(
      yield* Effect.serviceOption(FileSystem.FileSystem),
      () => defaultFs,
    );
    const pathsSvc = Option.getOrElse(yield* Effect.serviceOption(Path.Path), () => defaultPath);
    const scope = yield* Scope.make();
    watchers.set(threadId, { refs: 1, stop: () => Scope.close(scope, Exit.void) });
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
      const initPaths = Option.flatMap(runtime, (r) =>
        AgentSessionScanner.decodeImportedTranscriptPayload(r.runtimePayload),
      ).pipe(
        Option.map((p) => [...new Set(p.importedTranscripts?.map((s) => s.filePath))]),
        Option.getOrElse((): string[] => []),
      );
      const watched = new Set<string>();
      const lastFp = new Map<string, string>();
      let inFlight = 0;

      // Ignore zero-byte `-wal`/`-journal` files in fingerprints so SQLite checkpoint truncation does not trigger phantom re-syncs.
      const fpOf = (filePath: string) => {
        const dir = pathsSvc.dirname(filePath);
        return Effect.forEach([...watchNames(pathsSvc.basename(filePath))].toSorted(), (entry) =>
          fs.stat(pathsSvc.join(dir, entry)).pipe(
            Effect.map((info) => {
              const sz = Number(info.size);
              if (sz === 0 && (entry.endsWith("-wal") || entry.endsWith("-journal"))) return null;
              return `${entry}:${sz}:${Option.getOrElse(
                Option.map(info.mtime, (d) => d.getTime()),
                () => 0,
              )}`;
            }),
            Effect.orElseSucceed(() => null),
          ),
        ).pipe(Effect.map((parts) => parts.filter((p): p is string => p !== null).join("|")));
      };
      const recordFp = (p: string) =>
        fpOf(p).pipe(
          Effect.tap((fp) =>
            Effect.sync(() => {
              lastFp.set(p, fp);
              if (fp) syncedCache.set(threadId, { path: p, fp });
            }),
          ),
        );
      const refreshAll = Effect.forEach([...watched], recordFp, { discard: true });
      // Hold `inFlight > 0` across sync + fingerprint refresh so watcher events caused by our own read do not loop.
      const runSync = Effect.uninterruptibleMask((restore) =>
        Effect.sync(() => void (inFlight += 1)).pipe(
          Effect.andThen(restore(sync)),
          Effect.tap((p) => (p ? recordFp(p) : Effect.void)),
          Effect.ensuring(
            refreshAll.pipe(Effect.ensuring(Effect.sync(() => void (inFlight -= 1)))),
          ),
        ),
      );
      const watch = Effect.fnUntraced(function* (filePath: string) {
        if (watched.has(filePath)) return;
        watched.add(filePath);
        const names = watchNames(pathsSvc.basename(filePath));
        yield* recordFp(filePath);
        yield* fs.watch(pathsSvc.dirname(filePath)).pipe(
          Stream.filter((ev) => inFlight === 0 && names.has(pathsSvc.basename(ev.path))),
          Stream.debounce("750 millis"),
          Stream.runForEach(() =>
            fpOf(filePath).pipe(
              Effect.flatMap((fp) =>
                fp === lastFp.get(filePath) ? Effect.void : runSync.pipe(Effect.asVoid),
              ),
            ),
          ),
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() => {
              watched.delete(filePath);
              lastFp.delete(filePath);
            }),
          ),
          Effect.forkIn(scope),
        );
      });

      for (const p of initPaths) yield* watch(p);
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      let watchedPt: C.OrchestrationV2ProviderThread["id"] | null = null;
      let pathlessPt: C.OrchestrationV2ProviderThread["id"] | null = null;
      yield* eventSink.stream({ threadId, afterSequence, eventType: "run.updated" }).pipe(
        Stream.runForEach(({ event }) =>
          Effect.gen(function* () {
            if (
              event.type !== "run.updated" ||
              !TERMINAL_RUN_STATUSES.has(event.payload.status) ||
              event.payload.providerThreadId === pathlessPt
            )
              return;
            if (event.payload.providerThreadId === watchedPt && watched.size > 0)
              return yield* refreshAll;
            const p = yield* runSync;
            if (p) {
              yield* watch(p);
              watchedPt = event.payload.providerThreadId;
              pathlessPt = null;
            } else if (
              syncedPathless.get(threadId)?.providerThreadId === event.payload.providerThreadId
            ) {
              pathlessPt = event.payload.providerThreadId;
            }
          }),
        ),
        Effect.ignore,
        Effect.forkIn(scope),
      );

      // Skip initial cold sync when cached file fingerprint is unchanged or a pathless session was synced within `PATHLESS_COOLDOWN_MS`.
      const cached = syncedCache.get(threadId);
      if (cached && cached.fp && (yield* fpOf(cached.path)) === cached.fp)
        return yield* watch(cached.path);
      const pathless = syncedPathless.get(threadId);
      if (pathless) {
        const [nowMs, activeId] = yield* Effect.all([
          Clock.currentTimeMillis,
          orchestrator.getThreadRecords(threadId, [], {}).pipe(
            Effect.map((r) => r.thread.activeProviderThreadId),
            Effect.orElseSucceed(() => null),
          ),
        ]);
        if (
          activeId === pathless.providerThreadId &&
          nowMs - pathless.syncedAtMs < PATHLESS_COOLDOWN_MS
        ) {
          pathlessPt = activeId;
          return;
        }
      }
      const nativePath = yield* runSync;
      if (nativePath) yield* watch(nativePath);
      else pathlessPt = syncedPathless.get(threadId)?.providerThreadId ?? pathlessPt;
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
