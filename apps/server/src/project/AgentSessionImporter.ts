import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionScanError,
  AgentSessionSource,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type AgentSessionImportInput,
  type AgentSessionImportResult,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import { matchImportedMessages, nativeRunEvents } from "./NativeHistoryEvents.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterThreadSnapshot,
  ProviderHistoryTool,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import {
  isTrafficThreadCircuitTripped,
  reportTrafficColdStart,
} from "../traffic/TrafficMonitorHook.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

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
  const ordinal = input.index + 1;
  const suffix = input.native
    ? `native:${input.native.providerThreadId}:${input.native.sourceId}`
    : String(input.index).padStart(6, "0");
  const messageId = input.existing?.messageId ?? MessageId.make(`${input.threadId}:${suffix}`);
  const turnItemId =
    input.existing?.itemId ??
    TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${input.threadId}:${suffix}`);
  const at = dateTime(input.message.createdAt);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: input.native?.runId ?? null,
    nodeId: null,
    providerThreadId: input.native?.providerThreadId ?? null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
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

function historyTruncatedEvent(input: {
  readonly threadId: ThreadId;
  readonly at: DateTime.Utc;
  readonly omittedMessageCount: number;
}): OrchestrationV2DomainEvent {
  const { threadId, at, omittedMessageCount } = input;
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      message: `${omittedMessageCount} earlier ${omittedMessageCount === 1 ? "message was" : "messages were"} not imported. This thread keeps the first user message and the most recent history. The original session transcript is unchanged.`,
    },
  };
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

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const historyServices = yield* Effect.context<
    Digest.Digest | FileSystem.FileSystem | Path.Path
  >();
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
  const importRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId: input.projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    // Imports run in full access, except under a policy ceiling: then in the project's default,
    // which the policy keeps under it, so imported threads never sit above the ceiling.
    const runtimeMode =
      ceiling === undefined
        ? DEFAULT_RUNTIME_MODE
        : yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (cause) => new AgentSessionScanError({ operation: "read-settings", cause }),
            ),
            Effect.map((settings) => {
              const mode = resolveProjectSettings(settings, input.projectId, project).settings
                .defaultRuntimeMode;
              return isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;
            }),
          );
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    // The thread's project owns its transcripts: a linked worktree import records the worktree as cwd.
    // A deleted thread's transcripts are not imported any more, so the scan reads them again.
    const completedSources = (yield* Effect.forEach(runtimeRows, (runtime) => {
      const imported = AgentSessionScanner.decodeImportedTranscriptPayload(
        runtime.runtimePayload,
      ).pipe(Option.flatMapNullishOr((payload) => payload.importedTranscripts));
      if (Option.isNone(imported) || imported.value.length === 0) return Effect.succeed([]);
      return orchestrator.getThreadRecords(runtime.threadId, []).pipe(
        Effect.map(({ thread }) =>
          thread.projectId === input.projectId && thread.deletedAt === null ? imported.value : [],
        ),
        Effect.catch((cause) =>
          isProjectionStoreThreadNotFoundError(cause.cause)
            ? Effect.succeed([])
            : Effect.fail(new AgentSessionScanError({ operation: "read-projects", cause })),
        ),
      );
    })).flat();
    const outcomes = scanner.recentThreads(project.workspaceRoot, completedSources);
    const importedThreadIds = new Set<ThreadId>();
    let importedCount = 0;
    let skippedCount = 0;

    yield* Stream.runForEach(outcomes, (outcome) =>
      Effect.gen(function* () {
        if (outcome._tag === "Skipped") {
          skippedCount += 1;
          return;
        }
        const source = outcome.source;
        const threadId = ThreadId.make(
          `import:${source.providerInstanceId}:${source.providerSessionId}`,
        );
        if (outcome._tag === "AlreadyImported") {
          importedThreadIds.add(threadId);
          return;
        }
        if (outcome._tag === "Duplicate") {
          if (importedThreadIds.has(threadId)) {
            yield* runtimes.recordImportedTranscript({ threadId, source }).pipe(Effect.ignore);
          }
          return;
        }

        const imported = yield* Effect.gen(function* () {
          const thread = outcome.thread;
          if (
            thread.source === "claudeAgent" &&
            !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
          ) {
            return yield* new AgentSessionUnresumableSessionError({
              source: thread.source,
              providerSessionId: thread.providerSessionId,
            });
          }
          const driver = ProviderDriverKind.make(thread.source);
          // Pi resumes by session file path; its session UUID only names the thread.
          const nativeThreadId =
            thread.source === "pi" ? source.filePath : thread.providerSessionId;
          const persistRuntime = runtimes.upsert(
            {
              threadId,
              providerName: driver,
              providerInstanceId: thread.providerInstanceId,
              adapterKey: driver,
              runtimeMode,
              status: "stopped",
              lastSeenAt: thread.updatedAt,
              resumeCursor:
                thread.source === "claudeAgent"
                  ? { threadId, resume: thread.providerSessionId }
                  : { threadId: nativeThreadId },
              runtimePayload: { cwd: outcome.worktree?.path ?? project.workspaceRoot },
            },
            { onConflict: "ignore" },
          );
          const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
          if (Option.isSome(existing)) {
            if (existing.value.thread.projectId !== input.projectId) {
              return yield* new AgentSessionThreadProjectConflictError({
                threadId,
                expectedProjectId: input.projectId,
                actualProjectId: existing.value.thread.projectId,
              });
            }
            if (existing.value.thread.historyOrigin !== "v1_import") {
              return yield* new AgentSessionThreadModifiedError({ threadId });
            }
          }
          if (Option.isSome(existing) && existing.value.thread.deletedAt === null) {
            // A transcript can change after the import. A thread without runs holds only
            // imported history, so it takes the changed messages; record the transcript
            // only once the thread holds exactly its messages.
            const current = yield* threadCommands.withLock(
              threadId,
              Effect.gen(function* () {
                const { messages: stored, runs } = yield* orchestrator.getThreadRecords(threadId, [
                  "messages",
                  "runs",
                ]);
                const changed = thread.messages.flatMap((message, index) =>
                  stored[index]?.role === message.role && stored[index]?.text === message.text
                    ? []
                    : messageEvents({ threadId, index, message }),
                );
                if (changed.length === 0 && stored.length === thread.messages.length) return true;
                if (runs.length > 0) {
                  // Turns run here shift positions against a capped transcript window, so match
                  // by content: only a transcript message the thread lacks counts as skipped.
                  const unmatched = new Map<string, number>();
                  for (const { role, text } of stored) {
                    const key = `${role}:${text}`;
                    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
                  }
                  const holdsAll = thread.messages.every(({ role, text }) => {
                    const key = `${role}:${text}`;
                    const left = unmatched.get(key) ?? 0;
                    unmatched.set(key, left - 1);
                    return left > 0;
                  });
                  return holdsAll ? null : false;
                }
                if (stored.length > thread.messages.length) return false;
                const events = [
                  ...(thread.omittedMessageCount > 0
                    ? [
                        historyTruncatedEvent({
                          threadId,
                          at: existing.value.thread.createdAt,
                          omittedMessageCount: thread.omittedMessageCount,
                        }),
                      ]
                    : []),
                  ...changed,
                ];
                // Import event ids name a message slot, and a slot's later revisions need their own.
                yield* eventSink.write({
                  events: yield* Effect.forEach(events, (event) =>
                    Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                      ...event,
                      id,
                    })),
                  ),
                });
                return true;
              }),
            );
            if (current !== true) return current;
            yield* persistRuntime;
            yield* runtimes.recordImportedTranscript({ threadId, source });
            importedThreadIds.add(threadId);
            return null;
          }

          const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
          const providerThreadId = idAllocator.derive.providerThread({
            driver,
            providerInstanceId: thread.providerInstanceId,
            nativeThreadId,
          });
          const createdAt = dateTime(thread.createdAt);
          const updatedAt = dateTime(thread.updatedAt);
          const appThread: OrchestrationV2AppThread = {
            createdBy: "system",
            creationSource: "server",
            id: threadId,
            projectId: input.projectId,
            title: thread.title.trim() === "" ? "Untitled thread" : thread.title,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: { instanceId: thread.providerInstanceId, model },
            runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: outcome.worktree?.branch ?? null,
            worktreePath: outcome.worktree?.path ?? null,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: providerThreadId,
            historyOrigin: "v1_import",
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt,
            updatedAt,
            archivedAt: null,
            settledOverride: "settled",
            settledAt: updatedAt,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          const providerThread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: nativeThreadId,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            createdAt,
            updatedAt,
          };

          const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
            {
              id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
              type: "thread.created",
              threadId,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: createdAt,
              payload: appThread,
            },
            ...(thread.omittedMessageCount > 0
              ? [
                  historyTruncatedEvent({
                    threadId,
                    at: createdAt,
                    omittedMessageCount: thread.omittedMessageCount,
                  }),
                ]
              : []),
            ...thread.messages.flatMap((message, index) =>
              messageEvents({ threadId, index, message }),
            ),
            {
              id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${providerThreadId}`),
              type: "provider-thread.updated",
              threadId,
              driver,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: updatedAt,
              payload: providerThread,
            },
          ];
          // A deleted thread comes back as its transcript alone. Finish its purge, then create
          // it again in the tombstone: clients reload a thread whose replay holds a creation.
          const committed = Option.isNone(existing)
            ? yield* eventSink.write({ unlessNativeThreadOwned: providerThread, events })
            : yield* threadCommands.withLock(
                threadId,
                Effect.gen(function* () {
                  yield* maintenance.purgeDeletedThread(threadId);
                  // The purge leaves a thread that a live fork still shows or that queued teardown
                  // still reads; its title marks one that ran. That teardown works by thread id,
                  // so it must not find the thread restored.
                  const kept = yield* orchestrator.getThreadRecords(threadId, []);
                  if (
                    kept.thread.deletedAt === null ||
                    kept.thread.title !== ProjectionMaintenance.DELETED_THREAD_TITLE
                  ) {
                    return null;
                  }
                  // The tombstone keeps the first import's creation event, and its id with it.
                  return yield* eventSink.write({
                    unlessNativeThreadOwned: providerThread,
                    events: yield* Effect.forEach(events, (event) =>
                      Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                        ...event,
                        id,
                      })),
                    ),
                  });
                }),
              );
          if (committed === null) return false;
          if (committed.length === 0) return null;
          yield* persistRuntime;
          yield* runtimes.recordImportedTranscript({ threadId, source });
          return true;
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not import an agent session", {
              provider: outcome.thread.source,
              sessionId: outcome.thread.providerSessionId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (imported === true) {
          importedThreadIds.add(threadId);
          importedCount += 1;
        } else if (imported === false) {
          skippedCount += 1;
        }
      }),
    );

    return { importedCount, skippedCount } satisfies AgentSessionImportResult;
  });

  const readSnapshot = Effect.fn("AgentSessionImporter.readSnapshot")(function* (
    thread: OrchestrationV2AppThread,
    providerThread: OrchestrationV2ProviderThread,
    nativeThreadId: string,
    workspaceRoot: string,
  ) {
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: thread.id,
    });
    // The registry admits this open against sign-in changes, like any other open.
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
        const companions = yield* Effect.forEach(historyFiles?.companions ?? [], (path) =>
          fs.exists(path),
        );
        const absent: ProviderAdapterThreadSnapshot = {
          providerThread,
          messages: [],
          runtimeRequests: [],
          historyProfile: file,
          ...(companions.some(Boolean) ? {} : { historyMissing: true as const }),
        };
        return absent;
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

  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) =>
                messageEvents({ threadId: input.threadId, index, message }),
              ),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const snapshot = yield* readSnapshot(
      thread,
      providerThread,
      nativeThreadId,
      input.workspaceRoot,
    ).pipe(Effect.provide(historyServices));
    if (snapshot.historyMissing) return 0;
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) =>
      (message.role === "user" || message.role === "assistant") && message.text.trim() !== ""
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
            },
          ]
        : [],
    );
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  const PATHLESS_SYNC_COOLDOWN_MS = 5 * 60_000;
  const syncedPathlessCache = new Map<
    ThreadId,
    {
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly syncedAtMs: number;
    }
  >();

  const reconcile = Effect.fn("AgentSessionImporter.reconcile")(function* (threadId: ThreadId) {
    const binding = yield* orchestrator.getThreadRecords(threadId, ["providerThreads", "runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting", "queued"],
    });
    if (
      binding.thread.deletedAt ||
      binding.thread.nativeDeletionPending ||
      binding.runs.length ||
      !binding.thread.activeProviderThreadId
    )
      return;
    const provider = binding.providerThreads.find(
      (row) => row.id === binding.thread.activeProviderThreadId,
    );
    const nativeId = provider?.nativeThreadRef?.nativeId;
    if (
      !provider ||
      !nativeId ||
      provider.nativeThreadRef?.strength !== "strong" ||
      provider.appThreadId !== threadId
    )
      return;
    // Antigravity, ACP Registry, and T3-native Codex threads do not need background CLI cold starts
    // to re-read history that T3 itself just executed; keep reconcile only for v1_import sessions.
    if (
      (provider.driver === "antigravity" ||
        provider.driver === "acpRegistry" ||
        provider.driver === "codex") &&
      binding.thread.historyOrigin !== "v1_import"
    )
      return;
    const project = yield* projects.getById(binding.thread.projectId);
    if (Option.isNone(project)) return;
    const snapshot = yield* readSnapshot(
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
        if (
          current.thread.deletedAt ||
          current.thread.nativeDeletionPending ||
          current.thread.activeProviderThreadId !== provider.id ||
          !DateTime.Equivalence(current.thread.updatedAt, binding.thread.updatedAt) ||
          current.providerThreads.find((row) => row.id === provider.id)?.nativeThreadRef
            ?.nativeId !== nativeId ||
          current.runs.some((r) =>
            ["preparing", "starting", "running", "waiting", "queued"].includes(r.status),
          )
        )
          return;
        const liveProvider = current.providerThreads.find((row) => row.id === provider.id)!;
        // A rewind to the start can remove the native file before the replacement binding commits.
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
            const attempt = attempts.get(run.activeAttemptId);
            const turn = attempt?.providerTurnId && turns.get(attempt.providerTurnId);
            const cursor = turn?.nativeTurnRef?.nativeId;
            if (
              !cursor ||
              (turn.nativeThreadRef?.nativeId && turn.nativeThreadRef.nativeId !== nativeId) ||
              retained.has(cursor)
            )
              break;
            if (!rolledBack.size && cursor !== known.head) break;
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
            for (const node of old.nodes)
              if (node.runId && rolledBack.has(node.runId))
                mirrored.push({
                  type: "node.updated",
                  threadId,
                  runId: node.runId,
                  nodeId: node.id,
                  id: yield* idAllocator.allocate.event({ threadId }),
                  occurredAt: yield* DateTime.now,
                  payload: { ...node, status: "rolled_back" },
                });
            for (const check of old.checkpoints)
              if (check.runId && rolledBack.has(check.runId))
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
            for (const [i, m] of visible.entries())
              existing.set(matched[i]!.id, { messageId: m.id, itemId: byMessage.get(m.id)! });
            truncationNotice = turnItems.find(
              (item): item is Extract<OrchestrationV2TurnItem, { type: "system_notice" }> =>
                item.type === "system_notice" &&
                item.id === `${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`,
            );
            for (const [i, t] of thoughts.entries())
              existing.set(nativeThoughts[i]!.id, { itemId: t.id });
          }
        }
        // Prefer the provider's item identity. Legacy file imports have only text, so require a unique sequence.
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
                const candidate = plain[i - tail.length + 1 + j]!.m;
                return candidate.role === old.role && candidate.text === old.text;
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
          );
          events.push(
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
      const syncedAtMs = yield* Clock.currentTimeMillis;
      syncedPathlessCache.set(threadId, { providerThreadId: provider.id, syncedAtMs });
    }
    return snapshot.transcriptPath;
  });
  const reads = new Map<
    ThreadId,
    Deferred.Deferred<string | undefined, Effect.Error<ReturnType<typeof reconcile>>>
  >();
  const syncBoundThread = Effect.fn("AgentSessionImporter.syncBoundThread")((threadId: ThreadId) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const current = reads.get(threadId);
        if (current) return yield* restore(Deferred.await(current));
        const deferred = Deferred.makeUnsafe<
          string | undefined,
          Effect.Error<ReturnType<typeof reconcile>>
        >();
        reads.set(threadId, deferred);
        const result = yield* Effect.exit(
          restore(reconcile(threadId).pipe(Effect.provide(historyServices))),
        );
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
  const followBoundThread = Effect.fn("AgentSessionImporter.followBoundThread")(function* (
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
    const fs = yield* FileSystem.FileSystem;
    const pathsService = yield* Path.Path;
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
              if (size === 0 && (entry.endsWith("-wal") || entry.endsWith("-journal"))) {
                return null;
              }
              const mtime = Option.getOrElse(
                Option.map(info.mtime, (date) => date.getTime()),
                () => 0,
              );
              return `${entry}:${size}:${mtime}`;
            }),
            Effect.orElseSucceed(() => null),
          ),
        ).pipe(
          Effect.map((parts) => parts.filter((part): part is string => part !== null).join("|")),
        );
      const recordSyncedPath = (path: string) =>
        fingerprintFor(
          pathsService.dirname(path),
          watchNamesForPath(pathsService.basename(path)),
        ).pipe(
          Effect.tap((fingerprint) =>
            Effect.sync(() => {
              lastFingerprintByPath.set(path, fingerprint);
              if (fingerprint.length > 0) {
                syncedTranscriptCache.set(threadId, { path, fingerprint });
              }
            }),
          ),
        );
      const refreshFingerprints = Effect.forEach(
        [...watchSpecs.entries()],
        ([path]) => recordSyncedPath(path),
        { discard: true },
      );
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
      const watch = Effect.fn("AgentSessionImporter.watchTranscript")(function* (path: string) {
        if (watched.has(path)) return;
        watched.add(path);
        const dir = pathsService.dirname(path);
        const name = pathsService.basename(path);
        const watchNames = watchNamesForPath(name);
        watchSpecs.set(path, { dir, names: watchNames });
        const initialFingerprint = yield* fingerprintFor(dir, watchNames);
        lastFingerprintByPath.set(path, initialFingerprint);
        if (initialFingerprint.length > 0) {
          syncedTranscriptCache.set(threadId, { path, fingerprint: initialFingerprint });
        }
        yield* fs.watch(dir).pipe(
          Stream.filter(
            (event) => syncInFlight === 0 && watchNames.has(pathsService.basename(event.path)),
          ),
          Stream.debounce("750 millis"),
          Stream.runForEach(() =>
            Effect.gen(function* () {
              const nextFingerprint = yield* fingerprintFor(dir, watchNames);
              if (nextFingerprint === lastFingerprintByPath.get(path)) return;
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
      // A new thread or a running turn may not have a watchable transcript at subscription time.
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
            )
              return;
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
        const cachedFingerprint = yield* fingerprintFor(
          pathsService.dirname(cached.path),
          watchNamesForPath(pathsService.basename(cached.path)),
        );
        if (cachedFingerprint.length > 0 && cachedFingerprint === cached.fingerprint) {
          yield* watch(cached.path);
          return;
        }
      }
      const pathlessCached = syncedPathlessCache.get(threadId);
      if (pathlessCached) {
        const [nowMs, activeProviderId] = yield* Effect.all([
          Clock.currentTimeMillis,
          orchestrator.getThreadRecords(threadId, [], {}).pipe(
            Effect.map((records) => records.thread.activeProviderThreadId),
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
      if (nativePath) {
        yield* watch(nativePath);
      } else {
        const syncedPathless = syncedPathlessCache.get(threadId);
        if (syncedPathless) {
          pathlessProvider = syncedPathless.providerThreadId;
        }
      }
    });
    yield* follow.pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Native history watcher failed", { threadId, cause }),
      ),
      Effect.forkIn(scope),
    );
  });
  return { importRecentAgentThreads, importNativeHistory, syncBoundThread, followBoundThread };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);
