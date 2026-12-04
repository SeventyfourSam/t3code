import {
  CommandId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Outbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadCommands from "./ThreadCommandExecutor.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

type Target = Extract<OrchestrationEffectRequestV2, { type: "provider-history.delete" }>;
type Finalize = Extract<OrchestrationEffectRequestV2, { type: "provider-history.finalize" }>;

class NativeHistoryDeletionError extends Schema.TaggedError<NativeHistoryDeletionError>()(
  "NativeHistoryDeletionError",
  {
    message: Schema.String,
  },
) {}
const failure = (message: string) => new NativeHistoryDeletionError({ message });
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export interface RetiredNativeSessionDeleteInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly nativeId: string;
  readonly historyProfile?: string;
  readonly storeCwd?: string;
}

export class NativeHistoryDeletion extends Context.Reference<{
  readonly remove: (
    threadId: ThreadId,
    commandId: CommandId,
    target: Target,
  ) => Effect.Effect<void, unknown>;
  readonly removeRetiredNativeSession: (
    input: RetiredNativeSessionDeleteInput,
  ) => Effect.Effect<boolean, unknown>;
  readonly finalize: (
    threadId: ThreadId,
    commandId: CommandId,
    target: Finalize,
  ) => Effect.Effect<void, unknown>;
}>("t3/NativeHistoryDeletion", {
  defaultValue: () => ({
    remove: () => Effect.fail(failure("Native history service is unavailable.")),
    removeRetiredNativeSession: () => Effect.succeed(false),
    finalize: () => Effect.fail(failure("Native history service is unavailable.")),
  }),
}) {}

export const layer = Layer.effect(
  NativeHistoryDeletion,
  Effect.gen(function* () {
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const sink = yield* EventSink.EventSinkV2;
    const commands = yield* ThreadCommands.ThreadCommandExecutor;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* Outbox.EffectOutboxV2;
    return {
      remove: Effect.fn("NativeHistoryDeletion.remove")(function* (threadId, commandId, target) {
        const instance = yield* instances.getInstance(target.providerInstanceId);
        if (!instance || instance.driverKind !== target.driver)
          return yield* failure(
            `Native history provider ${target.providerInstanceId} is unavailable.`,
          );
        const { thread } = yield* threads.getThreadRecords(threadId, []);
        if (thread.nativeDeletionPending !== commandId) return;
        if (target.unverified)
          return yield* failure("The provider has not confirmed this native session's identity.");
        if (target.driver !== "codex") {
          const others = yield* sql`SELECT 1 FROM orchestration_v2_projection_provider_threads p
            JOIN orchestration_v2_projection_threads t ON t.thread_id=p.thread_id
            WHERE p.provider_instance_id=${target.providerInstanceId} AND p.thread_id<>${threadId} AND t.deleted_at IS NULL
            AND json_extract(p.payload_json,'$.nativeThreadRef.nativeId')=${target.nativeId}
            UNION ALL SELECT 1 FROM orchestration_v2_projection_run_attempts a
            JOIN orchestration_v2_projection_threads t ON t.thread_id=a.thread_id
            WHERE a.provider_instance_id=${target.providerInstanceId} AND a.thread_id<>${threadId} AND t.deleted_at IS NULL
            AND json_extract(a.payload_json,'$.nativeThreadId')=${target.nativeId} LIMIT 1`;
          if (others.length)
            return yield* failure("Another T3 thread still owns this native session.");
        }
        const project = yield* projects.get(thread.projectId, { includeDeleted: true });
        const cwd =
          target.storeCwd ?? thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
        if (!cwd) return yield* failure("Missing native session workspace.");
        if (
          target.historyProfile &&
          instance.orchestrationAdapter.historyFilesFor &&
          instance.orchestrationAdapter.historyFilesFor(target.nativeId)?.transcript !==
            target.historyProfile
        )
          return yield* failure("The provider's history profile changed.");
        if (instance.deleteNativeHistory)
          return yield* instance.deleteNativeHistory({ cwd, nativeId: target.nativeId });
        if (instance.acpSessionManagement)
          return yield* instance.acpSessionManagement.deleteSession({
            cwd,
            sessionId: target.nativeId,
          });
        if (instance.orchestrationAdapter.deleteStoredSession)
          return yield* instance.orchestrationAdapter.deleteStoredSession(cwd, target.nativeId);
        if (
          target.driver !== "codex" &&
          target.driver !== "opencode" &&
          target.driver !== "claudeAgent"
        )
          return yield* failure(`${target.driver} does not support deleting saved sessions.`);
        const adapter = yield* adapters.get(target.providerInstanceId);
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `history-delete:${commandId}:${target.providerInstanceId}`,
          ),
          initialNativeThreadId: target.nativeId,
          ...(target.historyProfile ? { expectedHistoryProfile: target.historyProfile } : {}),
          modelSelection: { ...thread.modelSelection, instanceId: target.providerInstanceId },
          runtimePolicy: { cwd, runtimeMode: "approval-required", interactionMode: "default" },
        });
        if (!session.deleteNativeHistory)
          return yield* failure(`${target.driver} does not support deleting saved sessions.`);
        if (session.listNativeDescendants) {
          const nativeIds = encodeIds([
            target.nativeId,
            ...(yield* session.listNativeDescendants(target.nativeId)),
          ]);
          const owners = yield* sql<{ thread_id: string }>`
          WITH owners(thread_id) AS (
            SELECT provider.thread_id FROM orchestration_v2_projection_provider_threads provider
            WHERE provider.provider_instance_id = ${target.providerInstanceId} AND provider.driver = ${target.driver}
              AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') IN (SELECT value FROM json_each(${nativeIds}))
            UNION
            SELECT attempt.thread_id FROM orchestration_v2_projection_run_attempts attempt
            WHERE attempt.provider_instance_id = ${target.providerInstanceId}
              AND json_extract(attempt.payload_json, '$.nativeThreadId') IN (SELECT value FROM json_each(${nativeIds}))
          )
          SELECT thread.thread_id FROM owners JOIN orchestration_v2_projection_threads thread USING(thread_id)
          WHERE thread.deleted_at IS NULL AND thread.thread_id <> ${threadId}
            AND json_extract(thread.payload_json, '$.nativeDeletionPending') IS NULL
        `;
          for (const owner of owners) {
            yield* threads.dispatch({
              type: "thread.delete",
              threadId: ThreadId.make(owner.thread_id),
              commandId: CommandId.make(`${commandId}:cascade:${owner.thread_id}`),
            });
          }
        }
        yield* session.deleteNativeHistory(target.nativeId);
      }, Effect.scoped),
      removeRetiredNativeSession: Effect.fn("NativeHistoryDeletion.removeRetiredNativeSession")(
        function* (input) {
          const instance = yield* instances.getInstance(input.providerInstanceId);
          if (!instance || instance.driverKind !== input.driver) return false;
          const { thread } = yield* threads.getThreadRecords(input.threadId, []);
          if (thread.deletedAt !== null) return false;

          // Never delete a native session still referenced by any other live T3 thread (e.g. fork).
          const others = yield* sql`SELECT 1 FROM orchestration_v2_projection_provider_threads p
            JOIN orchestration_v2_projection_threads t ON t.thread_id=p.thread_id
            WHERE p.provider_instance_id=${input.providerInstanceId} AND p.thread_id<>${input.threadId} AND t.deleted_at IS NULL
            AND json_extract(p.payload_json,'$.nativeThreadRef.nativeId')=${input.nativeId}
            UNION ALL SELECT 1 FROM orchestration_v2_projection_run_attempts a
            JOIN orchestration_v2_projection_threads t ON t.thread_id=a.thread_id
            WHERE a.provider_instance_id=${input.providerInstanceId} AND a.thread_id<>${input.threadId} AND t.deleted_at IS NULL
            AND json_extract(a.payload_json,'$.nativeThreadId')=${input.nativeId} LIMIT 1`;
          if (others.length > 0) return false;

          const project = yield* projects.get(thread.projectId, { includeDeleted: true });
          const cwd =
            input.storeCwd ?? thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
          if (!cwd) return false;
          if (
            input.historyProfile &&
            instance.orchestrationAdapter.historyFilesFor &&
            instance.orchestrationAdapter.historyFilesFor(input.nativeId)?.transcript !==
              input.historyProfile
          ) {
            return false;
          }
          if (instance.deleteNativeHistory) {
            yield* instance.deleteNativeHistory({ cwd, nativeId: input.nativeId });
            return true;
          }
          if (instance.acpSessionManagement) {
            yield* instance.acpSessionManagement.deleteSession({
              cwd,
              sessionId: input.nativeId,
            });
            return true;
          }
          if (instance.orchestrationAdapter.deleteStoredSession) {
            yield* instance.orchestrationAdapter.deleteStoredSession(cwd, input.nativeId);
            return true;
          }
          if (
            input.driver !== "codex" &&
            input.driver !== "opencode" &&
            input.driver !== "claudeAgent"
          ) {
            return false;
          }
          const adapter = yield* adapters.get(input.providerInstanceId);
          const session = yield* adapter.openSession({
            threadId: input.threadId,
            providerSessionId: ProviderSessionId.make(
              `retired-delete:${input.providerInstanceId}:${input.nativeId}`,
            ),
            initialNativeThreadId: input.nativeId,
            ...(input.historyProfile ? { expectedHistoryProfile: input.historyProfile } : {}),
            modelSelection: { ...thread.modelSelection, instanceId: input.providerInstanceId },
            runtimePolicy: { cwd, runtimeMode: "approval-required", interactionMode: "default" },
          });
          if (!session.deleteNativeHistory) return false;
          if (session.listNativeDescendants) {
            const nativeIds = encodeIds([
              input.nativeId,
              ...(yield* session.listNativeDescendants(input.nativeId)),
            ]);
            const owners = yield* sql<{ thread_id: string }>`
              WITH owners(thread_id) AS (
                SELECT provider.thread_id FROM orchestration_v2_projection_provider_threads provider
                WHERE provider.provider_instance_id = ${input.providerInstanceId} AND provider.driver = ${input.driver}
                  AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') IN (SELECT value FROM json_each(${nativeIds}))
                UNION
                SELECT attempt.thread_id FROM orchestration_v2_projection_run_attempts attempt
                WHERE attempt.provider_instance_id = ${input.providerInstanceId}
                  AND json_extract(attempt.payload_json, '$.nativeThreadId') IN (SELECT value FROM json_each(${nativeIds}))
              )
              SELECT thread.thread_id FROM owners JOIN orchestration_v2_projection_threads thread USING(thread_id)
              WHERE thread.deleted_at IS NULL AND thread.thread_id <> ${input.threadId}
              LIMIT 1
            `;
            // Skip rather than cascading if another live thread still shares a descendant.
            if (owners.length > 0) return false;
          }
          yield* session.deleteNativeHistory(input.nativeId);
          return true;
        },
        Effect.scoped,
      ),
      finalize: Effect.fn("NativeHistoryDeletion.finalize")(
        (threadId: ThreadId, commandId: CommandId, request: Finalize) =>
          commands.withLock(
            threadId,
            Effect.gen(function* () {
              const projection = yield* store.getThreadRecords(threadId, [
                "providerThreads",
                "providerTurns",
                "providerSessions",
                "runs",
                "nodes",
                "attempts",
                "runtimeRequests",
                "subagents",
              ]);
              if (
                projection.thread.nativeDeletionPending !== commandId ||
                projection.thread.deletedAt
              )
                return;
              const now = yield* DateTime.now;
              const { nativeDeletionPending: _pending, ...thread } = projection.thread;
              const confirmed = new Set<string>();
              for (const deletion of request.deletions) {
                const row = yield* outbox.get(deletion.effectId);
                if (Option.isNone(row) || row.value.status !== "succeeded") {
                  const detail = Option.isSome(row) ? row.value.lastError : null;
                  const noticeId = TurnItemId.make(`native-delete-failed:${commandId}`);
                  yield* sink.write({
                    events: [
                      {
                        id: yield* ids.allocate.event({ threadId }),
                        type: "thread.metadata-updated",
                        threadId,
                        occurredAt: now,
                        payload: { ...thread, updatedAt: now },
                      },
                      {
                        id: yield* ids.allocate.event({ threadId }),
                        type: "turn-item.updated",
                        threadId,
                        occurredAt: now,
                        payload: {
                          id: noticeId,
                          threadId,
                          nodeId: null,
                          runId: projection.runs.at(-1)?.id ?? null,
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: yield* store.getNextTurnItemOrdinal(threadId),
                          type: "system_notice",
                          title: null,
                          status: "failed",
                          startedAt: now,
                          completedAt: now,
                          updatedAt: now,
                          message: `Native history deletion failed for ${deletion.providerInstanceId}. ${detail?.split("\n")[0]?.slice(0, 320) || "Retry the deletion."}`,
                        },
                      },
                    ],
                  });
                  return;
                }
                confirmed.add(`${deletion.providerInstanceId}\0${deletion.nativeId}`);
              }
              const command = {
                type: "thread.delete" as const,
                threadId,
                commandId: CommandId.make(`${commandId}:finish`),
              };
              const plan = yield* planThreadDeletion({
                command,
                projection: { ...projection, thread },
                now,
                idAllocator: ids,
                attachmentIds: yield* store.getThreadAttachmentIds(threadId),
                confirmed,
              });
              yield* sink.commitCommand({
                commandId: command.commandId,
                commandType: command.type,
                threadId,
                acceptedAt: now,
                events: plan.events,
                effects: plan.effects,
              });
            }),
          ),
      ),
    };
  }),
);
