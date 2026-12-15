import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";

export const planNativeThreadDeletion = Effect.fn("ThreadDeletionCustom.planNativeThreadDeletion")(
  function* (input: {
    readonly command: Extract<OrchestrationV2Command, { type: "thread.delete" }>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "attempts"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "providerThreads" | "providerTurns">>;
    readonly confirmed?: ReadonlySet<string> | undefined;
    readonly now: DateTime.Utc;
    readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: Array<PendingOrchestrationEffectV2>;
  }) {
    const { command, projection, now, idAllocator, events, effects } = input;
    const nativeSessions = new Set<string>();
    const deletions: Array<{
      effectId: string;
      nativeId: string;
      providerInstanceId: typeof projection.thread.providerInstanceId;
    }> = [];
    const owned = new Map(
      (projection.providerThreads ?? [])
        .filter((p) => p.appThreadId === command.threadId)
        .map((p) => [p.id, p]),
    );
    const targets = [...owned.values()].map((p) => ({
      provider: p,
      nativeId: p.nativeThreadRef?.nativeId,
      verified: p.nativeThreadRef?.strength === "strong" && p.nativeThreadRef.driver === p.driver,
      suffix: String(p.id),
    }));
    const nativeTurnBindings = new Set(
      projection.providerTurns?.flatMap((turn) =>
        turn.nativeThreadRef?.strength === "strong" && turn.runAttemptId
          ? [
              `${turn.providerThreadId}\0${turn.runAttemptId}\0${turn.nativeThreadRef.driver}\0${turn.nativeThreadRef.nativeId}`,
            ]
          : [],
      ),
    );
    for (const attempt of projection.attempts) {
      const provider = owned.get(attempt.providerThreadId);
      if (
        provider &&
        attempt.nativeThreadId &&
        provider.providerInstanceId === attempt.providerInstanceId &&
        provider.nativeThreadRef?.nativeId !== attempt.nativeThreadId
      ) {
        const verified = nativeTurnBindings.has(
          `${provider.id}\0${attempt.id}\0${provider.driver}\0${attempt.nativeThreadId}`,
        );
        targets.push({
          provider,
          nativeId: attempt.nativeThreadId,
          verified,
          suffix: `attempt:${attempt.id}`,
        });
      }
    }
    for (const { provider, nativeId, verified, suffix } of targets.sort(
      (a, b) => Number(b.verified) - Number(a.verified),
    )) {
      if (!nativeId) continue;
      const key = `${provider.providerInstanceId}\0${nativeId}`;
      if (nativeSessions.has(key) || input.confirmed?.has(key)) continue;
      nativeSessions.add(key);
      const effectId = `effect:${command.commandId}:provider-history.delete:${suffix}`;
      deletions.push({ effectId, nativeId, providerInstanceId: provider.providerInstanceId });
      effects.push({
        id: effectId,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-history.delete",
          driver: provider.driver,
          providerInstanceId: provider.providerInstanceId,
          nativeId,
          ...(provider.nativeMetadata?.observedHistory?.nativeId === nativeId
            ? { historyProfile: provider.nativeMetadata.observedHistory.profile }
            : {}),
          ...(provider.driver === "cursor" && provider.nativeMetadata?.cursorStoreCwd
            ? { storeCwd: provider.nativeMetadata.cursorStoreCwd }
            : {}),
          ...(!verified ? { unverified: true as const } : {}),
        },
      });
    }
    if (!deletions.length) return null;
    const pendingId = yield* idAllocator.allocate.event({
      threadId: command.threadId,
      commandId: command.commandId,
    });
    return {
      events: [
        {
          id: pendingId,
          type: "thread.metadata-updated" as const,
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            nativeDeletionPending: command.commandId,
            updatedAt: now,
          },
        },
        ...events.filter((e) => e.type !== "thread.deleted"),
      ],
      effects: [
        ...effects.filter(
          (e) =>
            e.request.type === "provider-session.detach" ||
            e.request.type === "provider-history.delete",
        ),
        {
          id: `effect:${command.commandId}:provider-history.finalize`,
          threadId: command.threadId,
          commandId: command.commandId,
          request: { type: "provider-history.finalize" as const, deletions },
        },
      ],
    };
  },
);
