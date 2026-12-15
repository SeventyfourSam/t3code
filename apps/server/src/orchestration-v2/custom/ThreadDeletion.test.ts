import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { applyToProjection, emptyProjection } from "../ProjectionStore.ts";
import { planThreadDeletion } from "../ThreadDeletion.ts";

const threadId = ThreadId.make("thread:delete-plan");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const createdAt = DateTime.makeUnsafe("2026-09-01T00:00:00.000Z");
const deletedAt = DateTime.makeUnsafe("2026-09-04T00:00:00.000Z");
const command = {
  type: "thread.delete" as const,
  commandId: CommandId.make("command:delete-plan"),
  threadId,
};

it.effect("retains T3 content and attachments until every bound native history is deleted", () =>
  Effect.gen(function* () {
    const projection = emptyProjection({
      id: EventId.make("event:delete-plan-created"),
      type: "thread.created",
      threadId,
      occurredAt: createdAt,
      payload: {
        id: threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make("project:delete-plan"),
        title: "Delete the thread",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/feature",
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const provider = {
      id: ProviderThreadId.make("provider-thread:delete-plan"),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { nativeId: "native-parent", driver, strength: "strong" as const },
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      createdAt,
      updatedAt: createdAt,
    };
    const input = {
      command,
      projection: { ...projection, providerThreads: [provider, provider] },
      attachmentIds: ["photo"],
      now: deletedAt,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
    };
    const staged = yield* planThreadDeletion(input);
    assert.equal(
      staged.events.some((e) => e.type === "thread.deleted"),
      false,
    );
    const pending = staged.events.reduce(applyToProjection, input.projection);
    assert.equal(pending.thread.nativeDeletionPending, command.commandId);
    assert.deepEqual(
      staged.effects.map((e) => e.request.type).filter((t) => t !== "provider-session.detach"),
      ["provider-history.delete", "provider-history.finalize"],
    );
    const done = yield* planThreadDeletion({
      ...input,
      confirmed: new Set([`${providerInstanceId}\0native-parent`]),
    });
    assert.equal(
      done.events.some((e) => e.type === "thread.deleted"),
      true,
    );
    assert.equal(
      done.effects.some((e) => e.request.type === "attachment.cleanup"),
      true,
    );
  }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);
