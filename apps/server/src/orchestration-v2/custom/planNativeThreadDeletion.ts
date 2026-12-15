/**
 * Custom planning hook called from `ThreadDeletion.ts` (`planThreadDeletion`) before local purge effects.
 * When a thread owns unconfirmed native provider sessions, replaces immediate `thread.deleted` with a
 * two-phase plan: marks `nativeDeletionPending`, enqueues `provider-history.delete` effects, and ends
 * with `provider-history.finalize` (which re-enters `planThreadDeletion` with `confirmed` populated).
 */
import type * as C from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";

export const planNativeThreadDeletion = Effect.fn("ThreadDeletionCustom.planNativeThreadDeletion")(
  function* (i: {
    readonly command: Extract<C.OrchestrationV2Command, { type: "thread.delete" }>;
    readonly projection: Pick<C.OrchestrationV2ThreadProjection, "thread" | "attempts"> &
      Partial<Pick<C.OrchestrationV2ThreadProjection, "providerThreads" | "providerTurns">>;
    readonly confirmed?: ReadonlySet<string> | undefined;
    readonly now: DateTime.Utc;
    readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
    readonly events: ReadonlyArray<C.OrchestrationV2DomainEvent>;
    readonly effects: Array<PendingOrchestrationEffectV2>;
  }) {
    const { command, projection, now, idAllocator, events, effects } = i;
    const owned = new Map(
      (projection.providerThreads ?? [])
        .filter((p) => p.appThreadId === command.threadId)
        .map((p) => [p.id, p]),
    );
    const strongTurns = new Set(
      projection.providerTurns?.flatMap((t) =>
        t.nativeThreadRef?.strength === "strong" && t.runAttemptId
          ? [
              `${t.providerThreadId}\0${t.runAttemptId}\0${t.nativeThreadRef.driver}\0${t.nativeThreadRef.nativeId}`,
            ]
          : [],
      ),
    );
    // Collects nativeIds from both owned providerThreads and historical run attempts, sorting verified
    // strong-ref targets first so deduplication preserves verification status per (instance, nativeId).
    const targets = [
      ...[...owned.values()].map((provider) => ({
        provider,
        nativeId: provider.nativeThreadRef?.nativeId,
        verified:
          provider.nativeThreadRef?.strength === "strong" &&
          provider.nativeThreadRef.driver === provider.driver,
        suffix: String(provider.id),
      })),
      ...projection.attempts.flatMap((a) => {
        const provider = owned.get(a.providerThreadId);
        return provider &&
          a.nativeThreadId &&
          provider.providerInstanceId === a.providerInstanceId &&
          provider.nativeThreadRef?.nativeId !== a.nativeThreadId
          ? [
              {
                provider,
                nativeId: a.nativeThreadId,
                verified: strongTurns.has(
                  `${provider.id}\0${a.id}\0${provider.driver}\0${a.nativeThreadId}`,
                ),
                suffix: `attempt:${a.id}`,
              },
            ]
          : [];
      }),
    ].toSorted((a, b) => Number(b.verified) - Number(a.verified));

    const seen = new Set<string>();
    const deletions: Array<{
      effectId: string;
      nativeId: string;
      providerInstanceId: C.ProviderInstanceId;
    }> = [];
    for (const { provider, nativeId, verified, suffix } of targets) {
      const key = `${provider.providerInstanceId}\0${nativeId}`;
      if (!nativeId || seen.has(key) || i.confirmed?.has(key)) continue;
      seen.add(key);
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
          ...(provider.nativeMetadata?.observedHistory?.nativeId === nativeId && {
            historyProfile: provider.nativeMetadata.observedHistory.profile,
          }),
          ...(provider.driver === "cursor" &&
            provider.nativeMetadata?.cursorStoreCwd && {
              storeCwd: provider.nativeMetadata.cursorStoreCwd,
            }),
          ...(!verified && { unverified: true as const }),
        },
      });
    }
    // Returning null lets `ThreadDeletion.ts` proceed directly with immediate local deletion and cleanup.
    if (!deletions.length) return null;

    // Strips `thread.deleted` and defers attachment/content purge until `NativeHistoryDeletion.finalize` succeeds.
    return {
      events: [
        {
          id: yield* idAllocator.allocate.event({
            threadId: command.threadId,
            commandId: command.commandId,
          }),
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
