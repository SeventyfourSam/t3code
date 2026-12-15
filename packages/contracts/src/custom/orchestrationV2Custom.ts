/**
 * Custom orchestration v2 schemas and helpers for session rollover, context breakdown/audit, and
 * composer token/image thresholds. Re-exported by `orchestrationV2.ts` and spread into
 * `providerRuntime.ts` token usage structs and `custom/rpcCustom.ts` WS RPC definitions.
 */
import * as Schema from "effect/Schema";
import { ProviderThreadId, RunId, ThreadId } from "../baseSchemas.ts";
import type { OrchestrationV2ProviderThread as PT } from "../orchestrationV2.ts";
import { ProviderDriverKind } from "../providerInstance.ts";
import * as D from "./schemaDsl.ts";

const Scope = D.lit("global project");
const DefectFields = { threadId: ThreadId, cause: D.opt(Schema.Defect()) };
export const ContextCompactionAdvice = D.S({
  decision: D.lit("suggest_compact suggest_new_thread"),
  reason: D.NonEmpty.check(Schema.isMaxLength(240)),
  updatedAt: D.Str,
});
export type ContextCompactionAdvice = typeof ContextCompactionAdvice.Type;
export const ContextMetricThresholds = D.S({
  defaultLimitTokens: D.Pos,
  ...D.f(
    D.NN,
    "tokenWarn tokenDanger imageCountWarn imageCountDanger imageBytesWarn imageBytesDanger",
  ),
  ...D.f(D.NNF, "cacheWarn cacheDanger speedWarn speedDanger quotaWarn quotaDanger"),
});
export type ContextMetricThresholds = typeof ContextMetricThresholds.Type;
export const CustomTokenUsageFields = {
  ...D.f(D.opt(D.NN), "activeImageCount activeImageBytes"),
  effectiveLimitTokens: D.opt(D.Pos),
  compactionAdvice: D.opt(D.nul(ContextCompactionAdvice)),
  metricThresholds: D.opt(ContextMetricThresholds),
};
export const CustomProviderTurnTokenUsageFields = {
  outputTokensPerSecond: D.opt(D.NNF),
  ...CustomTokenUsageFields,
};
export const ObservedHistoryMetadata = D.S({
  ...D.f(D.NonEmpty, "nativeId profile path"),
  head: D.opt(D.NonEmpty),
});
export const OrchestrationV2RolloverKind = D.lit("summary_request anchor");
export type OrchestrationV2RolloverKind = typeof OrchestrationV2RolloverKind.Type;
export const CustomProviderThreadFields = {
  pendingRollover: D.opt(D.Bool),
  nativeHistoryPrunedAt: D.opt(D.NDt),
  freedNativeBytes: D.opt(D.NNN),
};
// Excludes pruned, closed, archived, subagent-owned, and unmaterialized `not_loaded` provider
// threads so retired or placeholder cores cannot hijack app-thread activation after rollover.
export const shouldProviderThreadActivateAppThread = (
  t: Pick<
    PT,
    D.Words<"appThreadId ownerNodeId status firstRunOrdinal nativeThreadRef providerSessionId nativeHistoryPrunedAt">
  >,
) =>
  t.appThreadId !== null &&
  t.ownerNodeId === null &&
  t.nativeHistoryPrunedAt == null &&
  t.status !== "archived" &&
  t.status !== "closed" &&
  !(t.status === "not_loaded" && !t.firstRunOrdinal && !t.nativeThreadRef && !t.providerSessionId);
// Upstream projection refreshes omit custom rollover fields; carry forward existing local values
// whenever an incoming snapshot leaves those keys `undefined`.
export function preserveProviderThreadRolloverState(incoming: PT, existing: PT | undefined): PT {
  if (!existing) return incoming;
  let patch: Record<string, unknown> | undefined;
  for (const k of ["pendingRollover", "nativeHistoryPrunedAt", "freedNativeBytes"] as const) {
    if (incoming[k] === undefined && existing[k] !== undefined) (patch ??= {})[k] = existing[k];
  }
  return patch ? { ...incoming, ...patch } : incoming;
}
// Drops subagent-owned threads and unreferenced draft shells while always retaining the active core.
export const isCanonicalRootProviderCore = (
  t: Pick<PT, "id" | "ownerNodeId" | "firstRunOrdinal">,
  activeId: ProviderThreadId | null,
) => t.ownerNodeId === null && (t.firstRunOrdinal !== null || t.id === activeId);
export const CUSTOM_ORCHESTRATION_V2_WS_METHODS = {
  getThreadSessionMetrics: "orchestration.getThreadSessionMetrics",
  setThreadPendingRollover: "orchestration.setThreadPendingRollover",
  getThreadContextDetails: "orchestration.getThreadContextDetails",
} as const;
export const OrchestrationV2ThreadSessionCoreMetrics = D.S({
  providerThreadId: ProviderThreadId,
  coreIndex: D.Pos,
  driver: ProviderDriverKind,
  status: D.lit("active hot_retained retired pruned"),
  createdAt: D.Dt,
  nativeHistoryPrunedAt: D.NDt,
  ...D.f(D.NStr, "model nativeSessionId"),
  ...D.f(D.Bool, "pendingRollover rollbackable"),
  ...D.f(D.NPos, "firstRunOrdinal lastRunOrdinal"),
  ...D.f(D.NN, "compactionCount nativeFileCount"),
  ...D.f(D.NNN, "nativeStorageBytes freedNativeBytes"),
});
export type OrchestrationV2ThreadSessionCoreMetrics =
  typeof OrchestrationV2ThreadSessionCoreMetrics.Type;
export const OrchestrationV2HotZoneFormalTurn = D.S({
  runId: RunId,
  ordinal: D.Pos,
  providerThreadId: D.nul(ProviderThreadId),
  coreIndex: D.NPos,
  userMessagePreview: D.Str,
});
export type OrchestrationV2HotZoneFormalTurn = typeof OrchestrationV2HotZoneFormalTurn.Type;
export const OrchestrationV2ThreadSessionSqliteMetrics = D.S(
  D.f(D.NN, "totalBytes qaBytes qaRunCount workItemBytes workItemCount prunedRunCount"),
);
export type OrchestrationV2ThreadSessionSqliteMetrics =
  typeof OrchestrationV2ThreadSessionSqliteMetrics.Type;
const SessionMetricsIn = D.S({ threadId: ThreadId });
const SessionMetricsOut = D.S({
  threadId: ThreadId,
  measuredAt: D.Dt,
  hotRollbackFormalTurns: D.NN,
  cores: D.arr(OrchestrationV2ThreadSessionCoreMetrics),
  hotZoneTurns: D.arr(OrchestrationV2HotZoneFormalTurn),
  nextRetireCoreBytes: D.NNN,
  sqlite: OrchestrationV2ThreadSessionSqliteMetrics,
  ...D.f(D.Bool, "pendingRollover rolloverEnabled activeProviderSupportsRollback"),
  ...D.f(D.NPos, "turnsUntilNextCoreRetire nextRetireCoreIndex"),
  totals: D.S(
    D.f(
      D.NN,
      "nativeBytes sqliteBytes totalBytes activeCoreCount retainedCoreCount prunedCoreCount freedNativeBytes",
    ),
  ),
});
const RolloverIO = D.S({ threadId: ThreadId, pendingRollover: D.Bool });
export class OrchestrationV2SetThreadPendingRolloverError extends Schema.TaggedError<OrchestrationV2SetThreadPendingRolloverError>()(
  "OrchestrationV2SetThreadPendingRolloverError",
  { ...DefectFields, message: D.Str },
) {}
export class OrchestrationV2GetThreadSessionMetricsError extends Schema.TaggedError<OrchestrationV2GetThreadSessionMetricsError>()(
  "OrchestrationV2GetThreadSessionMetricsError",
  DefectFields,
) {
  override get message() {
    return "Failed to read thread session metrics.";
  }
}
export const OrchestrationV2ContextSegmentKey = D.lit(
  "base_overhead tool_outputs tool_calls reasoning conversation other",
);
export type OrchestrationV2ContextSegmentKey = typeof OrchestrationV2ContextSegmentKey.Type;
export const OrchestrationV2ContextSegment = D.S({
  key: OrchestrationV2ContextSegmentKey,
  ...D.f(D.NN, "tokens bytes sharePct"),
});
export type OrchestrationV2ContextSegment = typeof OrchestrationV2ContextSegment.Type;
export const OrchestrationV2ContextToolStat = D.S({
  toolName: D.Str,
  ...D.f(D.NN, "calls tokens bytes"),
});
export type OrchestrationV2ContextToolStat = typeof OrchestrationV2ContextToolStat.Type;
export const OrchestrationV2ContextStepGrowth = D.S({
  ...D.f(D.NN, "stepIndex inputTokens"),
  deltaTokens: D.Int,
  cacheReadTokens: D.NNN,
});
export type OrchestrationV2ContextStepGrowth = typeof OrchestrationV2ContextStepGrowth.Type;
export const OrchestrationV2ThreadContextBreakdown = D.S({
  source: D.lit("antigravity claudeAgent codex projection"),
  driver: D.nul(ProviderDriverKind),
  model: D.NStr,
  avgDeltaPerStep: D.nul(D.Int),
  ...D.f(D.NN, "usedTokens stepCount"),
  ...D.f(D.NNN, "maxTokens cacheHitPct"),
  segments: D.arr(OrchestrationV2ContextSegment),
  topTools: D.arr(OrchestrationV2ContextToolStat),
  recentGrowth: D.arr(OrchestrationV2ContextStepGrowth),
});
export type OrchestrationV2ThreadContextBreakdown =
  typeof OrchestrationV2ThreadContextBreakdown.Type;
export const OrchestrationV2ContextFileEntry = D.S({
  scope: Scope,
  kind: D.lit("memory_index memory_topic instructions rules"),
  health: D.lit("ok warn bloat"),
  updatedAt: D.Dt,
  ...D.f(D.Str, "displayName path"),
  ...D.f(D.NN, "bytes lines estimatedTokens"),
  ...D.f(D.Bool, "alwaysInjected isUpstreamRepo"),
});
export type OrchestrationV2ContextFileEntry = typeof OrchestrationV2ContextFileEntry.Type;
export const OrchestrationV2ContextFilesSection = D.S({
  projectRoot: D.NStr,
  fingerprint: D.Str,
  ...D.f(D.arr(OrchestrationV2ContextFileEntry), "globalFiles projectFiles"),
  ...D.f(
    D.NN,
    "globalTotalBytes globalInjectedTokens projectTotalBytes projectInjectedTokens memoryTopicCount memoryTopicTotalBytes",
  ),
});
export type OrchestrationV2ContextFilesSection = typeof OrchestrationV2ContextFilesSection.Type;
export const OrchestrationV2ContextAuditSuggestion = D.S({
  scope: Scope,
  severity: D.lit("info warn high"),
  estimatedSavings: D.NStr,
  ...D.f(D.Str, "file action reason"),
});
export type OrchestrationV2ContextAuditSuggestion =
  typeof OrchestrationV2ContextAuditSuggestion.Type;
export const OrchestrationV2ContextFilesAudit = D.S({
  status: D.lit("idle running ready error"),
  fingerprint: D.Str,
  auditedAt: D.NDt,
  suggestions: D.arr(OrchestrationV2ContextAuditSuggestion),
  ...D.f(D.NStr, "auditedFingerprint model globalSummary projectSummary error"),
});
export type OrchestrationV2ContextFilesAudit = typeof OrchestrationV2ContextFilesAudit.Type;
const ContextDetailsIn = D.S({ threadId: ThreadId, forceAudit: D.opt(D.Bool) });
const ContextDetailsOut = D.S({
  threadId: ThreadId,
  measuredAt: D.Dt,
  context: OrchestrationV2ThreadContextBreakdown,
  files: OrchestrationV2ContextFilesSection,
  audit: OrchestrationV2ContextFilesAudit,
});
export class OrchestrationV2GetThreadContextDetailsError extends Schema.TaggedError<OrchestrationV2GetThreadContextDetailsError>()(
  "OrchestrationV2GetThreadContextDetailsError",
  DefectFields,
) {
  override get message() {
    return "Failed to read thread context details.";
  }
}
export {
  SessionMetricsIn as OrchestrationV2GetThreadSessionMetricsInput,
  SessionMetricsOut as OrchestrationV2GetThreadSessionMetricsResult,
  RolloverIO as OrchestrationV2SetThreadPendingRolloverInput,
  RolloverIO as OrchestrationV2SetThreadPendingRolloverResult,
  ContextDetailsIn as OrchestrationV2GetThreadContextDetailsInput,
  ContextDetailsOut as OrchestrationV2GetThreadContextDetailsResult,
};
export type OrchestrationV2GetThreadSessionMetricsInput = typeof SessionMetricsIn.Type;
export type OrchestrationV2GetThreadSessionMetricsResult = typeof SessionMetricsOut.Type;
export type OrchestrationV2SetThreadPendingRolloverInput = typeof RolloverIO.Type;
export type OrchestrationV2SetThreadPendingRolloverResult = typeof RolloverIO.Type;
export type OrchestrationV2GetThreadContextDetailsInput = typeof ContextDetailsIn.Type;
export type OrchestrationV2GetThreadContextDetailsResult = typeof ContextDetailsOut.Type;
export const CustomOrchestrationV2RpcSchemas = {
  getThreadSessionMetrics: { input: SessionMetricsIn, output: SessionMetricsOut },
  setThreadPendingRollover: { input: RolloverIO, output: RolloverIO },
  getThreadContextDetails: { input: ContextDetailsIn, output: ContextDetailsOut },
} as const;
