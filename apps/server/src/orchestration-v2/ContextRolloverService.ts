/**
 * Custom context-rollover state machine wired in `custom/runtimeLayerCustom.ts` and started by
 * `custom/serverCustom.ts`, with RPC entry from `custom/wsCustom.ts` and outbox dispatch from `EffectWorker.ts`.
 * Rotates compacted threads onto a fresh provider core via summary_request -> anchor -> held-run release,
 * and triggers `ThreadRetentionService.reconcileThreadRetention` after normal completed runs.
 */
import type * as C from "@t3tools/contracts";
import {
  CommandId,
  MessageId,
  OrchestrationV2SetThreadPendingRolloverError as RolloverErr,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { readContextPolicySync } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as NS from "./NativeCoreStorage.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Retention from "./ThreadRetentionService.ts";

type PT = C.OrchestrationV2ProviderThread;
type Run = C.OrchestrationV2Run;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

export const ROLLOVER_SUMMARY_REQUEST_PROMPT =
  "Internal context-rollover handoff request (do NOT call any tools, do NOT edit files, do NOT run commands).\nSummarize the current conversation state so a fresh session can continue seamlessly without losing any active context.\nInclude:\n1. Current active goal and exact user requirements/constraints.\n2. Completed work, key decisions, modified files, and verified facts.\n3. Any remaining open work, blockers, or exact next steps.\nOutput the handoff summary directly in plain Markdown.";

export const buildRolloverAnchorPrompt = (summary: string): string =>
  `<context_rollover_handoff>\nThis session continues an ongoing conversation in a fresh context window.\nTreat the following handoff summary as authoritative prior context.\n\n${summary.trim().slice(0, 40_000)}\n</context_rollover_handoff>\n\nAcknowledge that you have absorbed this context in one short sentence. Do NOT call tools, do NOT run commands, and do NOT modify files.`;

const scanTail = (
  filePath: string,
  needle: string,
  extract: (p: Record<string, unknown>) => string | null,
) => {
  for (const raw of (NS.readBoundedTailTextSync(filePath, 32 * 1024 * 1024) ?? "")
    .split("\n")
    .reverse()) {
    if (!raw.includes(needle)) continue;
    try {
      const res = extract(JSON.parse(raw) as Record<string, unknown>);
      if (res) return res;
    } catch {}
  }
  return null;
};

export const extractClaudeNativeSummaryFromFile = (filePath: string): string | null =>
  scanTail(filePath, '"isCompactSummary"', (p) => {
    if (p.isCompactSummary !== true) return null;
    const c = (p.message as { content?: unknown } | undefined)?.content;
    if (typeof c === "string") return c.trim() || null;
    return Array.isArray(c)
      ? c
          .flatMap((b) =>
            b && typeof b === "object" && b.type === "text" && typeof b.text === "string"
              ? [b.text]
              : [],
          )
          .join("\n")
          .trim() || null
      : null;
  });

export const extractAntigravityNativeSummaryFromFile = (filePath: string): string | null =>
  scanTail(filePath, '"CHECKPOINT"', (p) => {
    if (p.type !== "CHECKPOINT" || typeof p.content !== "string") return null;
    const idx = p.content.lastIndexOf("\n# Conversation Logs\n");
    const tail = idx >= 0 ? p.content.slice(idx) : "";
    const txt =
      idx >= 0 && (tail.includes("transcript.jsonl") || tail.includes("transcript_full.jsonl"))
        ? p.content.slice(0, idx)
        : p.content;
    return txt.trim() || null;
  });

// Prefer persisted compaction turn_item summaries; fall back to bounded tail scans of Claude JSONL
// or Antigravity transcripts (stripping trailing Conversation Logs pointers) to skip a summary_request turn.
export function resolveNativeCompactionSummary(input: {
  readonly providerThread: Pick<PT, "id" | "driver" | "nativeThreadRef">;
  readonly turnItems: ReadonlyArray<C.OrchestrationV2TurnItem>;
  readonly stateDir?: string | undefined;
  readonly claudeHome?: string | undefined;
}) {
  const { providerThread: pt, turnItems } = input;
  let [best, bestTs] = [null as string | null, -1];
  for (const i of turnItems) {
    if (
      i.type !== "compaction" ||
      i.status !== "completed" ||
      (i.providerThreadId !== undefined && i.providerThreadId !== pt.id) ||
      typeof i.summary !== "string" ||
      !i.summary.trim()
    )
      continue;
    const ts = i.completedAt?.epochMilliseconds ?? i.updatedAt.epochMilliseconds;
    if (ts >= bestTs) [bestTs, best] = [ts, i.summary.trim()];
  }
  if (best !== null) return { summary: best, source: "turn_item" as const };
  const nativeId = NS.resolveNativeId(pt);
  if (
    !nativeId ||
    !NS.SAFE_ID_RE.test(nativeId) ||
    (pt.driver !== "claudeAgent" && pt.driver !== "antigravity")
  )
    return null;
  const fp = NS.resolveNativeCoreTranscriptPathSync({
    driver: pt.driver,
    nativeId,
    stateDir: input.stateDir,
    claudeHome: input.claudeHome,
  });
  const isClaude = pt.driver === "claudeAgent";
  const summary = !fp
    ? null
    : isClaude
      ? extractClaudeNativeSummaryFromFile(fp)
      : extractAntigravityNativeSummaryFromFile(fp);
  return summary
    ? {
        summary,
        source: isClaude ? ("claude_jsonl" as const) : ("antigravity_transcript" as const),
      }
    : null;
}

const findHeldRun = (runs: ReadonlyArray<Run>, preferredId?: C.RunId) =>
  (preferredId ? runs.find((r) => r.id === preferredId) : undefined) ??
  runs
    .filter((r) => r.status === "queued" && r.queueHeld === true)
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))[0];

const isEligibleCore = (
  c: { readonly nativeHistoryPrunedAt?: unknown; readonly status: string } | undefined,
): c is NonNullable<typeof c> =>
  c !== undefined &&
  c.nativeHistoryPrunedAt == null &&
  c.status !== "archived" &&
  c.status !== "closed";

function setBounded<K, V>(map: Map<K, V>, k: K, v: V, max: number) {
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(k, v);
}

export class ContextRolloverService extends Context.Reference<{
  readonly executeRollover: (input: {
    readonly threadId: C.ThreadId;
    readonly sourceProviderThreadId: C.ProviderThreadId;
    readonly heldRunId: C.RunId;
  }) => Effect.Effect<void>;
  readonly handleRunTerminal: (threadId: C.ThreadId, run: Run) => Effect.Effect<void>;
  readonly setThreadPendingRollover: (input: {
    readonly threadId: C.ThreadId;
    readonly pendingRollover: boolean;
  }) => Effect.Effect<
    { readonly threadId: C.ThreadId; readonly pendingRollover: boolean },
    RolloverErr
  >;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}>("t3/orchestration-v2/ContextRolloverService", {
  defaultValue: () => ({
    executeRollover: () => Effect.void,
    handleRunTerminal: () => Effect.void,
    setThreadPendingRollover: (i) =>
      Effect.succeed({ threadId: i.threadId, pendingRollover: i.pendingRollover }),
    start: () => Effect.void,
  }),
}) {}

export const layer = Layer.effect(
  ContextRolloverService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const retention = yield* Retention.ThreadRetentionService;
    // Tracks in-flight rollover pairs per thread so summary_request/anchor completions know the fallback core.
    const pending = new Map<
      C.ThreadId,
      { readonly sourceId: C.ProviderThreadId; readonly heldRunId: C.RunId }
    >();

    const load = <const K extends ReadonlyArray<"runs" | "providerThreads" | "turnItems">>(
      threadId: C.ThreadId,
      tables: K,
    ) => projections.getThreadRecords(threadId, tables, {}).pipe(Effect.orElseSucceed(() => null));

    const setPending = (
      threadId: C.ThreadId,
      providerThreadId: C.ProviderThreadId,
      pendingRollover: boolean,
    ) =>
      orchestrator
        .updateProviderThreadRolloverState({ threadId, providerThreadId, pendingRollover })
        .pipe(Effect.ignore);

    const releaseAndResume = (
      threadId: C.ThreadId,
      runId: C.RunId,
      clearCoreId?: C.ProviderThreadId,
      restore = false,
    ) => {
      pending.delete(threadId);
      return orchestrator
        .releaseHeldRolloverRun({
          threadId,
          runId,
          ...(clearCoreId
            ? {
                clearPendingRolloverOn: clearCoreId,
                ...(restore ? { restoreActiveProviderThreadId: clearCoreId } : {}),
              }
            : {}),
          resumeNow: true,
        })
        .pipe(Effect.ignore);
    };

    const dispatchOrFallback = Effect.fn("ContextRolloverService.dispatchOrFallback")(function* (
      threadId: C.ThreadId,
      sourceId: C.ProviderThreadId,
      heldRun: Run,
      rolloverKind: "summary_request" | "anchor",
      text: string,
    ) {
      const isAnchor = rolloverKind === "anchor";
      const id = `rollover-${isAnchor ? "anchor" : "summary"}:${heldRun.id}`;
      pending.set(threadId, { sourceId, heldRunId: heldRun.id });
      const exit = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:${id}`),
          messageId: MessageId.make(id),
          threadId,
          text,
          attachments: [],
          modelSelection: heldRun.modelSelection,
          freshContext: isAnchor,
          rolloverKind,
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(Effect.exit);
      if (Exit.isFailure(exit)) {
        yield* Effect.logWarning(
          `rollover ${rolloverKind} dispatch failed; falling back to source core`,
          {
            threadId,
            sourceProviderThreadId: sourceId,
            heldRunId: heldRun.id,
            cause: exit.cause,
          },
        );
        yield* releaseAndResume(threadId, heldRun.id, sourceId, isAnchor);
        return false;
      }
      return true;
    });

    const dispatchAnchorAndRelease = Effect.fn("ContextRolloverService.dispatchAnchorAndRelease")(
      function* (
        threadId: C.ThreadId,
        sourceId: C.ProviderThreadId,
        heldRun: Run,
        summary: string,
      ) {
        // Clear pendingRollover before dispatching the fresh-context anchor, then unhold the queued user run
        // with resumeNow=false so it starts automatically once the anchor turn finishes on the new core.
        yield* setPending(threadId, sourceId, false);
        if (
          yield* dispatchOrFallback(
            threadId,
            sourceId,
            heldRun,
            "anchor",
            buildRolloverAnchorPrompt(summary),
          )
        )
          yield* orchestrator
            .releaseHeldRolloverRun({ threadId, runId: heldRun.id, resumeNow: false })
            .pipe(Effect.ignore);
      },
    );

    const handleRunTerminal = Effect.fn("ContextRolloverService.handleRunTerminal")(function* (
      threadId: C.ThreadId,
      run: Run,
    ) {
      if (run.rolloverKind === "summary_request") {
        const tracked = pending.get(threadId);
        const rec = yield* load(threadId, ["runs", "turnItems"]);
        const heldRun = rec ? findHeldRun(rec.runs, tracked?.heldRunId) : undefined;
        const sourceId =
          tracked?.sourceId ?? run.providerThreadId ?? rec?.thread.activeProviderThreadId;
        if (!rec || !heldRun || !sourceId) return void pending.delete(threadId);
        const text =
          run.status === "completed"
            ? rec.turnItems
                .flatMap((i) =>
                  i.type === "assistant_message" && i.runId === run.id && i.text.trim()
                    ? [i.text.trim()]
                    : [],
                )
                .join("\n\n")
            : "";
        return yield* text
          ? dispatchAnchorAndRelease(threadId, sourceId, heldRun, text)
          : releaseAndResume(threadId, heldRun.id, sourceId);
      }

      // On anchor failure, unhold the queued run and restore the previous core so user work is not stranded.
      if (run.rolloverKind === "anchor") {
        const tracked = pending.get(threadId);
        pending.delete(threadId);
        if (run.status === "completed") return;
        const rec = yield* load(threadId, ["runs", "providerThreads"]);
        const heldId =
          tracked?.heldRunId ??
          (rec ? findHeldRun(rec.runs)?.id : undefined) ??
          rec?.runs.find((r) => r.status === "queued")?.id;
        const fallbackId =
          tracked?.sourceId ??
          rec?.providerThreads
            .filter(
              (pt) =>
                pt.ownerNodeId === null &&
                pt.firstRunOrdinal !== null &&
                pt.id !== run.providerThreadId &&
                pt.nativeHistoryPrunedAt == null &&
                pt.status !== "closed",
            )
            .toSorted((a, b) => (b.lastRunOrdinal ?? 0) - (a.lastRunOrdinal ?? 0))[0]?.id;
        if (heldId) yield* releaseAndResume(threadId, heldId, fallbackId, Boolean(fallbackId));
        return;
      }

      if (run.status !== "completed") return;
      const policy = readContextPolicySync(config.stateDir).rollover;
      if (!policy.enabled) return;
      const rec = yield* load(threadId, ["runs", "providerThreads", "turnItems"]);
      if (!rec || rec.thread.deletedAt !== null) return;
      const active = rec.providerThreads.find((pt) => pt.id === rec.thread.activeProviderThreadId);
      // Codex manages compaction/rollout natively; only non-Codex cores auto-arm pendingRollover by compaction count.
      if (
        isEligibleCore(active) &&
        active.driver !== "codex" &&
        active.pendingRollover !== true &&
        Retention.countCoreCompactions({
          providerThreadId: active.id,
          runs: rec.runs,
          turnItems: rec.turnItems,
        }) >= policy.afterCompactions
      )
        yield* setPending(threadId, active.id, true);
      yield* retention
        .reconcileThreadRetention(threadId, { readPolicy: readContextPolicySync })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("thread retention reconcile failed", { threadId, cause }),
          ),
          Effect.ignore,
        );
    });

    return {
      executeRollover: Effect.fn("ContextRolloverService.executeRollover")(function* ({
        threadId,
        sourceProviderThreadId: sourceId,
        heldRunId,
      }) {
        const policy = readContextPolicySync(config.stateDir).rollover;
        const rec = yield* load(threadId, ["runs", "providerThreads", "turnItems"]);
        const heldRun = rec?.runs.find((r) => r.id === heldRunId);
        if (!rec || !heldRun || heldRun.status !== "queued") return;
        const sourceCore = rec.providerThreads.find((pt) => pt.id === sourceId);
        if (!policy.enabled || !sourceCore || rec.thread.activeProviderThreadId !== sourceId)
          return yield* releaseAndResume(threadId, heldRunId, sourceId);
        const nativeSummary = resolveNativeCompactionSummary({
          providerThread: sourceCore,
          turnItems: rec.turnItems,
          stateDir: config.stateDir,
        });
        if (nativeSummary)
          return yield* dispatchAnchorAndRelease(
            threadId,
            sourceId,
            heldRun,
            nativeSummary.summary,
          );
        yield* dispatchOrFallback(
          threadId,
          sourceId,
          heldRun,
          "summary_request",
          ROLLOVER_SUMMARY_REQUEST_PROMPT,
        );
      }),
      handleRunTerminal,
      setThreadPendingRollover: Effect.fn("ContextRolloverService.setThreadPendingRollover")(
        function* ({ threadId, pendingRollover }) {
          const fail = (message: string, cause?: unknown) =>
            new RolloverErr({ threadId, message, ...(cause !== undefined ? { cause } : {}) });
          const rec = yield* projections
            .getThreadRecords(threadId, ["providerThreads"], {})
            .pipe(
              Effect.mapError((cause) => fail("Failed to load thread state for rollover", cause)),
            );
          if (rec.thread.deletedAt !== null) return yield* fail("Cannot rollover a deleted thread");
          const active = rec.providerThreads.find(
            (pt) => pt.id === rec.thread.activeProviderThreadId,
          );
          if (!isEligibleCore(active))
            return yield* fail("No active provider core available for rollover");
          yield* orchestrator
            .updateProviderThreadRolloverState({
              threadId,
              providerThreadId: active.id,
              pendingRollover,
            })
            .pipe(Effect.mapError((cause) => fail("Failed to update rollover state", cause)));
          return { threadId, pendingRollover };
        },
      ),
      start: Effect.fn("ContextRolloverService.start")(function* () {
        // Bounded per-thread semaphores serialize terminal-run handling while `seen` dedupes replayed events.
        const locks = new Map<C.ThreadId, Semaphore.Semaphore>();
        const seen = new Map<C.RunId, string>();
        yield* forkParked(
          Stream.runForEach(orchestrator.streamDomainEvents, (e) => {
            if (
              e.type !== "run.updated" ||
              !TERMINAL_STATUSES.has(e.payload.status) ||
              seen.get(e.payload.id) === e.payload.status
            )
              return Effect.void;
            setBounded(seen, e.payload.id, e.payload.status, 512);
            let lock = locks.get(e.threadId);
            if (!lock) setBounded(locks, e.threadId, (lock = Semaphore.makeUnsafe(1)), 256);
            return Effect.forkChild(
              lock.withPermits(1)(
                handleRunTerminal(e.threadId, e.payload).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("context rollover run-terminal handler skipped", {
                      threadId: e.threadId,
                      runId: e.payload.id,
                      cause,
                    }),
                  ),
                ),
              ),
            ).pipe(Effect.asVoid);
          }),
        );
      }),
    };
  }),
);
