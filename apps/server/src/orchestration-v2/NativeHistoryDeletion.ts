import {
  CommandId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Outbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommands from "./ThreadCommandExecutor.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

type Target = Extract<OrchestrationEffectRequestV2, { type: "provider-history.delete" }>;
type Finalize = Extract<OrchestrationEffectRequestV2, { type: "provider-history.finalize" }>;

export class NativeHistoryDeletionError extends Schema.TaggedError<NativeHistoryDeletionError>()(
  "NativeHistoryDeletionError",
  { message: Schema.String },
) {}
const isNativeHistoryDeletionError = Schema.is(NativeHistoryDeletionError);
const failure = (message: string) => new NativeHistoryDeletionError({ message });
const toDeletionError = (cause: unknown) =>
  isNativeHistoryDeletionError(cause)
    ? cause
    : failure(cause instanceof Error ? cause.message : String(cause));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const SESSION_DELETE_DRIVERS = new Set(["codex", "opencode", "claudeAgent"]);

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
  ) => Effect.Effect<void, NativeHistoryDeletionError>;
  readonly removeRetiredNativeSession: (
    input: RetiredNativeSessionDeleteInput,
  ) => Effect.Effect<boolean, NativeHistoryDeletionError>;
  readonly finalize: (
    threadId: ThreadId,
    commandId: CommandId,
    target: Finalize,
  ) => Effect.Effect<void, NativeHistoryDeletionError>;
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

    const findOtherOwners = (
      threadId: ThreadId,
      providerInstanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      nativeIdsJson: string,
      excludePending: boolean,
    ) => sql<{ thread_id: string }>`
      WITH owners(thread_id) AS (
        SELECT provider.thread_id FROM orchestration_v2_projection_provider_threads provider
        WHERE provider.provider_instance_id = ${providerInstanceId} AND provider.driver = ${driver}
          AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') IN (SELECT value FROM json_each(${nativeIdsJson}))
        UNION
        SELECT attempt.thread_id FROM orchestration_v2_projection_run_attempts attempt
        WHERE attempt.provider_instance_id = ${providerInstanceId}
          AND json_extract(attempt.payload_json, '$.nativeThreadId') IN (SELECT value FROM json_each(${nativeIdsJson}))
      )
      SELECT thread.thread_id FROM owners JOIN orchestration_v2_projection_threads thread USING(thread_id)
      WHERE thread.deleted_at IS NULL AND thread.thread_id <> ${threadId}
        AND (${excludePending ? 1 : 0} = 0 OR json_extract(thread.payload_json, '$.nativeDeletionPending') IS NULL)
    `;

    const deleteCore = Effect.fn("NativeHistoryDeletion.deleteCore")(function* (input: {
      readonly mode: "thread_delete" | "retired_core";
      readonly threadId: ThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly nativeId: string;
      readonly historyProfile?: string | undefined;
      readonly storeCwd?: string | undefined;
      readonly commandId?: CommandId | undefined;
      readonly unverified?: true | undefined;
    }) {
      const strict = input.mode === "thread_delete";
      const reject = (message: string) =>
        strict ? Effect.fail(failure(message)) : Effect.succeed(false);

      const instance = yield* instances.getInstance(input.providerInstanceId);
      if (!instance || instance.driverKind !== input.driver) {
        return yield* reject(`Native history provider ${input.providerInstanceId} is unavailable.`);
      }
      const { thread } = yield* threads.getThreadRecords(input.threadId, []);
      if (strict) {
        if (thread.nativeDeletionPending !== input.commandId) return true;
        if (input.unverified) {
          return yield* failure("The provider has not confirmed this native session's identity.");
        }
      } else if (thread.deletedAt !== null) {
        return false;
      }

      if (!strict || input.driver !== "codex") {
        const others = yield* findOtherOwners(
          input.threadId,
          input.providerInstanceId,
          input.driver,
          encodeIds([input.nativeId]),
          false,
        );
        if (others.length > 0) {
          return yield* reject("Another T3 thread still owns this native session.");
        }
      }

      const project = yield* projects.get(thread.projectId, { includeDeleted: true });
      const cwd =
        input.storeCwd ?? thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
      if (!cwd) return yield* reject("Missing native session workspace.");
      if (
        input.historyProfile &&
        instance.orchestrationAdapter.historyFilesFor &&
        instance.orchestrationAdapter.historyFilesFor(input.nativeId)?.transcript !==
          input.historyProfile
      ) {
        return yield* reject("The provider's history profile changed.");
      }
      if (instance.deleteNativeHistory) {
        yield* instance.deleteNativeHistory({ cwd, nativeId: input.nativeId });
        return true;
      }
      if (instance.acpSessionManagement) {
        yield* instance.acpSessionManagement.deleteSession({ cwd, sessionId: input.nativeId });
        return true;
      }
      if (instance.orchestrationAdapter.deleteStoredSession) {
        yield* instance.orchestrationAdapter.deleteStoredSession(cwd, input.nativeId);
        return true;
      }
      if (!SESSION_DELETE_DRIVERS.has(input.driver)) {
        return yield* reject(`${input.driver} does not support deleting saved sessions.`);
      }

      const adapter = yield* adapters.get(input.providerInstanceId);
      const session = yield* adapter.openSession({
        threadId: input.threadId,
        providerSessionId: ProviderSessionId.make(
          strict
            ? `history-delete:${input.commandId}:${input.providerInstanceId}`
            : `retired-delete:${input.providerInstanceId}:${input.nativeId}`,
        ),
        initialNativeThreadId: input.nativeId,
        ...(input.historyProfile ? { expectedHistoryProfile: input.historyProfile } : {}),
        modelSelection: { ...thread.modelSelection, instanceId: input.providerInstanceId },
        runtimePolicy: { cwd, runtimeMode: "approval-required", interactionMode: "default" },
      });
      if (!session.deleteNativeHistory) {
        return yield* reject(`${input.driver} does not support deleting saved sessions.`);
      }
      if (session.listNativeDescendants) {
        const nativeIds = encodeIds([
          input.nativeId,
          ...(yield* session.listNativeDescendants(input.nativeId)),
        ]);
        const owners = yield* findOtherOwners(
          input.threadId,
          input.providerInstanceId,
          input.driver,
          nativeIds,
          strict,
        );
        if (!strict) {
          if (owners.length > 0) return false;
        } else {
          for (const owner of owners) {
            yield* threads.dispatch({
              type: "thread.delete",
              threadId: ThreadId.make(owner.thread_id),
              commandId: CommandId.make(`${input.commandId}:cascade:${owner.thread_id}`),
            });
          }
        }
      }
      yield* session.deleteNativeHistory(input.nativeId);
      return true;
    });

    return {
      remove: Effect.fn("NativeHistoryDeletion.remove")(
        (threadId, commandId, target) =>
          deleteCore({
            mode: "thread_delete",
            threadId,
            commandId,
            providerInstanceId: target.providerInstanceId,
            driver: target.driver,
            nativeId: target.nativeId,
            historyProfile: target.historyProfile,
            storeCwd: target.storeCwd,
            unverified: target.unverified,
          }).pipe(Effect.asVoid, Effect.mapError(toDeletionError)),
        Effect.scoped,
      ),
      removeRetiredNativeSession: Effect.fn("NativeHistoryDeletion.removeRetiredNativeSession")(
        (input) =>
          deleteCore({ mode: "retired_core", ...input }).pipe(Effect.mapError(toDeletionError)),
        Effect.scoped,
      ),
      finalize: Effect.fn("NativeHistoryDeletion.finalize")(
        (threadId: ThreadId, commandId: CommandId, request: Finalize) =>
          commands
            .withLock(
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
                ) {
                  return;
                }
                const now = yield* DateTime.now;
                const { nativeDeletionPending: _pending, ...thread } = projection.thread;
                const confirmed = new Set<string>();
                for (const deletion of request.deletions) {
                  const row = yield* outbox.get(deletion.effectId);
                  if (Option.isNone(row) || row.value.status !== "succeeded") {
                    const detail = Option.isSome(row) ? row.value.lastError : null;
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
                            id: TurnItemId.make(`native-delete-failed:${commandId}`),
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
            )
            .pipe(Effect.mapError(toDeletionError)),
      ),
    };
  }),
);
