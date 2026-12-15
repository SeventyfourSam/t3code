/**
 * Custom service wired in `custom/runtimeLayerCustom.ts`, driven by `EffectWorker.ts` (`provider-history.*`
 * outbox effects) and `ThreadRetentionService.ts` (`removeRetiredNativeSession`).
 * Deletes provider-side native session history with cross-thread ownership checks and two-phase
 * thread-delete finalization (`planNativeThreadDeletion.ts` -> `remove` -> `finalize`).
 */
import type * as C from "@t3tools/contracts";
import { CommandId, ProviderSessionId, ThreadId, TurnItemId } from "@t3tools/contracts";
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

type Err = NativeHistoryDeletionError;
const isErr = Schema.is(NativeHistoryDeletionError);
const failMsg = (message: string) => new NativeHistoryDeletionError({ message });
const toErr = (e: unknown) => (isErr(e) ? e : failMsg(e instanceof Error ? e.message : String(e)));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const SESSION_DELETE_DRIVERS = new Set(["codex", "opencode", "claudeAgent"]);
const FINALIZE_TABLES = [
  "providerThreads",
  "providerTurns",
  "providerSessions",
  "runs",
  "nodes",
  "attempts",
  "runtimeRequests",
  "subagents",
] as const;

export class NativeHistoryDeletion extends Context.Reference<{
  readonly remove: (
    threadId: C.ThreadId,
    commandId: C.CommandId,
    target: Target,
  ) => Effect.Effect<void, Err>;
  readonly removeRetiredNativeSession: (input: {
    readonly threadId: C.ThreadId;
    readonly providerInstanceId: C.ProviderInstanceId;
    readonly driver: C.ProviderDriverKind;
    readonly nativeId: string;
    readonly historyProfile?: string;
    readonly storeCwd?: string;
  }) => Effect.Effect<boolean, Err>;
  readonly finalize: (
    threadId: C.ThreadId,
    commandId: C.CommandId,
    target: Finalize,
  ) => Effect.Effect<void, Err>;
}>("t3/NativeHistoryDeletion", {
  defaultValue: () => ({
    remove: () => Effect.fail(failMsg("Native history service is unavailable.")),
    removeRetiredNativeSession: () => Effect.succeed(false),
    finalize: () => Effect.fail(failMsg("Native history service is unavailable.")),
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

    // Checks both provider_threads and run_attempts for other live threads sharing a nativeId;
    // `excludePending` ignores siblings already mid-delete during strict Codex descendant cascades.
    const findOwners = (
      threadId: C.ThreadId,
      instId: C.ProviderInstanceId,
      driver: C.ProviderDriverKind,
      nativeIdsJson: string,
      excludePending: boolean,
    ) => sql<{ thread_id: string }>`
      WITH owners(thread_id) AS (
        SELECT provider.thread_id FROM orchestration_v2_projection_provider_threads provider
        WHERE provider.provider_instance_id = ${instId} AND provider.driver = ${driver}
          AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') IN (SELECT value FROM json_each(${nativeIdsJson}))
        UNION
        SELECT attempt.thread_id FROM orchestration_v2_projection_run_attempts attempt
        WHERE attempt.provider_instance_id = ${instId}
          AND json_extract(attempt.payload_json, '$.nativeThreadId') IN (SELECT value FROM json_each(${nativeIdsJson}))
      )
      SELECT thread.thread_id FROM owners JOIN orchestration_v2_projection_threads thread USING(thread_id)
      WHERE thread.deleted_at IS NULL AND thread.thread_id <> ${threadId}
        AND (${excludePending ? 1 : 0} = 0 OR json_extract(thread.payload_json, '$.nativeDeletionPending') IS NULL)
    `;

    const deleteCore = Effect.fn("NativeHistoryDeletion.deleteCore")(function* (input: {
      readonly strict: boolean;
      readonly threadId: C.ThreadId;
      readonly providerInstanceId: C.ProviderInstanceId;
      readonly driver: C.ProviderDriverKind;
      readonly nativeId: string;
      readonly historyProfile?: string | undefined;
      readonly storeCwd?: string | undefined;
      readonly commandId?: C.CommandId | undefined;
      readonly unverified?: true | undefined;
    }) {
      const { strict, threadId, providerInstanceId: instId, driver, nativeId } = input;
      const reject = (msg: string) => (strict ? Effect.fail(failMsg(msg)) : Effect.succeed(false));
      const instance = yield* instances.getInstance(instId);
      if (!instance || instance.driverKind !== driver)
        return yield* reject(`Native history provider ${instId} is unavailable.`);
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      if (strict) {
        if (thread.nativeDeletionPending !== input.commandId) return true;
        if (input.unverified)
          return yield* failMsg("The provider has not confirmed this native session's identity.");
      } else if (thread.deletedAt !== null) return false;

      // Strict thread deletion checks nativeDeletionPending guard and blocks unverified nativeIds;
      // strict Codex skips the early owner check here because descendant cascading runs after openSession.
      if (
        (!strict || driver !== "codex") &&
        (yield* findOwners(threadId, instId, driver, encodeIds([nativeId]), false)).length > 0
      )
        return yield* reject("Another T3 thread still owns this native session.");
      const cwd =
        input.storeCwd ??
        thread.worktreePath ??
        Option.getOrUndefined(yield* projects.get(thread.projectId, { includeDeleted: true }))
          ?.workspaceRoot;
      if (!cwd) return yield* reject("Missing native session workspace.");
      if (
        input.historyProfile &&
        instance.orchestrationAdapter.historyFilesFor &&
        instance.orchestrationAdapter.historyFilesFor(nativeId)?.transcript !== input.historyProfile
      )
        return yield* reject("The provider's history profile changed.");
      // Dispatch order: direct instance hook -> ACP session manager -> adapter store helper -> openSession RPC.
      if (instance.deleteNativeHistory) {
        yield* instance.deleteNativeHistory({ cwd, nativeId });
        return true;
      }
      if (instance.acpSessionManagement) {
        yield* instance.acpSessionManagement.deleteSession({ cwd, sessionId: nativeId });
        return true;
      }
      if (instance.orchestrationAdapter.deleteStoredSession) {
        yield* instance.orchestrationAdapter.deleteStoredSession(cwd, nativeId);
        return true;
      }
      if (!SESSION_DELETE_DRIVERS.has(driver))
        return yield* reject(`${driver} does not support deleting saved sessions.`);

      const session = yield* (yield* adapters.get(instId)).openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          strict
            ? `history-delete:${input.commandId}:${instId}`
            : `retired-delete:${instId}:${nativeId}`,
        ),
        initialNativeThreadId: nativeId,
        ...(input.historyProfile ? { expectedHistoryProfile: input.historyProfile } : {}),
        modelSelection: { ...thread.modelSelection, instanceId: instId },
        runtimePolicy: { cwd, runtimeMode: "approval-required", interactionMode: "default" },
      });
      if (!session.deleteNativeHistory)
        return yield* reject(`${driver} does not support deleting saved sessions.`);
      if (session.listNativeDescendants) {
        const owners = yield* findOwners(
          threadId,
          instId,
          driver,
          encodeIds([nativeId, ...(yield* session.listNativeDescendants(nativeId))]),
          strict,
        );
        if (!strict) {
          if (owners.length > 0) return false;
        } else {
          for (const o of owners) {
            yield* threads.dispatch({
              type: "thread.delete",
              threadId: ThreadId.make(o.thread_id),
              commandId: CommandId.make(`${input.commandId}:cascade:${o.thread_id}`),
            });
          }
        }
      }
      yield* session.deleteNativeHistory(nativeId);
      return true;
    });

    return {
      remove: Effect.fn("NativeHistoryDeletion.remove")(
        (threadId, commandId, target) =>
          deleteCore({ strict: true, threadId, commandId, ...target }).pipe(
            Effect.asVoid,
            Effect.mapError(toErr),
          ),
        Effect.scoped,
      ),
      removeRetiredNativeSession: Effect.fn("NativeHistoryDeletion.removeRetiredNativeSession")(
        (input) => deleteCore({ strict: false, ...input }).pipe(Effect.mapError(toErr)),
        Effect.scoped,
      ),
      finalize: Effect.fn("NativeHistoryDeletion.finalize")(
        (threadId: C.ThreadId, commandId: C.CommandId, request: Finalize) =>
          commands
            .withLock(
              threadId,
              Effect.gen(function* () {
                const proj = yield* store.getThreadRecords(threadId, FINALIZE_TABLES);
                if (proj.thread.nativeDeletionPending !== commandId || proj.thread.deletedAt)
                  return;
                const now = yield* DateTime.now;
                const { nativeDeletionPending: _, ...thread } = proj.thread;
                const confirmed = new Set<string>();
                // Two-phase delete barrier under thread lock: if any provider-history.delete effect failed,
                // clear nativeDeletionPending and post a system_notice; otherwise commit final thread deletion.
                for (const del of request.deletions) {
                  const row = yield* outbox.get(del.effectId);
                  if (Option.isNone(row) || row.value.status !== "succeeded") {
                    const msg =
                      (Option.isSome(row) ? row.value.lastError : null)
                        ?.split("\n")[0]
                        ?.slice(0, 320) || "Retry the deletion.";
                    const evBase = { threadId, occurredAt: now };
                    return yield* sink.write({
                      events: [
                        {
                          ...evBase,
                          id: yield* ids.allocate.event({ threadId }),
                          type: "thread.metadata-updated",
                          payload: { ...thread, updatedAt: now },
                        },
                        {
                          ...evBase,
                          id: yield* ids.allocate.event({ threadId }),
                          type: "turn-item.updated",
                          payload: {
                            id: TurnItemId.make(`native-delete-failed:${commandId}`),
                            threadId,
                            nodeId: null,
                            runId: proj.runs.at(-1)?.id ?? null,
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
                            message: `Native history deletion failed for ${del.providerInstanceId}. ${msg}`,
                          },
                        },
                      ],
                    });
                  }
                  confirmed.add(`${del.providerInstanceId}\0${del.nativeId}`);
                }
                const command = {
                  type: "thread.delete" as const,
                  threadId,
                  commandId: CommandId.make(`${commandId}:finish`),
                };
                const plan = yield* planThreadDeletion({
                  command,
                  projection: { ...proj, thread },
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
            .pipe(Effect.mapError(toErr)),
      ),
    };
  }),
);
