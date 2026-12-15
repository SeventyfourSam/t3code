import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, ProviderThreadId, RunId, ThreadId } from "../baseSchemas.ts";
import { ProviderDriverKind } from "../providerInstance.ts";

export const OrchestrationV2GetThreadSessionMetricsInput = Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationV2GetThreadSessionMetricsInput =
  typeof OrchestrationV2GetThreadSessionMetricsInput.Type;

export const OrchestrationV2ThreadSessionCoreMetrics = Schema.Struct({
  providerThreadId: ProviderThreadId,
  coreIndex: PositiveInt,
  driver: ProviderDriverKind,
  model: Schema.NullOr(Schema.String),
  nativeSessionId: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "hot_retained", "retired", "pruned"]),
  pendingRollover: Schema.Boolean,
  firstRunOrdinal: Schema.NullOr(PositiveInt),
  lastRunOrdinal: Schema.NullOr(PositiveInt),
  compactionCount: NonNegativeInt,
  createdAt: Schema.DateTimeUtc,
  nativeHistoryPrunedAt: Schema.NullOr(Schema.DateTimeUtc),
  nativeStorageBytes: Schema.NullOr(NonNegativeInt),
  nativeFileCount: NonNegativeInt,
  freedNativeBytes: Schema.NullOr(NonNegativeInt),
  rollbackable: Schema.Boolean,
});
export type OrchestrationV2ThreadSessionCoreMetrics =
  typeof OrchestrationV2ThreadSessionCoreMetrics.Type;

export const OrchestrationV2HotZoneFormalTurn = Schema.Struct({
  runId: RunId,
  ordinal: PositiveInt,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  coreIndex: Schema.NullOr(PositiveInt),
  userMessagePreview: Schema.String,
});
export type OrchestrationV2HotZoneFormalTurn = typeof OrchestrationV2HotZoneFormalTurn.Type;

export const OrchestrationV2ThreadSessionSqliteMetrics = Schema.Struct({
  totalBytes: NonNegativeInt,
  qaBytes: NonNegativeInt,
  qaRunCount: NonNegativeInt,
  workItemBytes: NonNegativeInt,
  workItemCount: NonNegativeInt,
  prunedRunCount: NonNegativeInt,
});
export type OrchestrationV2ThreadSessionSqliteMetrics =
  typeof OrchestrationV2ThreadSessionSqliteMetrics.Type;

export const OrchestrationV2GetThreadSessionMetricsResult = Schema.Struct({
  threadId: ThreadId,
  measuredAt: Schema.DateTimeUtc,
  pendingRollover: Schema.Boolean,
  rolloverEnabled: Schema.Boolean,
  hotRollbackFormalTurns: NonNegativeInt,
  activeProviderSupportsRollback: Schema.Boolean,
  cores: Schema.Array(OrchestrationV2ThreadSessionCoreMetrics),
  hotZoneTurns: Schema.Array(OrchestrationV2HotZoneFormalTurn),
  turnsUntilNextCoreRetire: Schema.NullOr(PositiveInt),
  nextRetireCoreIndex: Schema.NullOr(PositiveInt),
  nextRetireCoreBytes: Schema.NullOr(NonNegativeInt),
  sqlite: OrchestrationV2ThreadSessionSqliteMetrics,
  totals: Schema.Struct({
    nativeBytes: NonNegativeInt,
    sqliteBytes: NonNegativeInt,
    totalBytes: NonNegativeInt,
    activeCoreCount: NonNegativeInt,
    retainedCoreCount: NonNegativeInt,
    prunedCoreCount: NonNegativeInt,
    freedNativeBytes: NonNegativeInt,
  }),
});
export type OrchestrationV2GetThreadSessionMetricsResult =
  typeof OrchestrationV2GetThreadSessionMetricsResult.Type;

export const OrchestrationV2SetThreadPendingRolloverInput = Schema.Struct({
  threadId: ThreadId,
  pendingRollover: Schema.Boolean,
});
export type OrchestrationV2SetThreadPendingRolloverInput =
  typeof OrchestrationV2SetThreadPendingRolloverInput.Type;

export const OrchestrationV2SetThreadPendingRolloverResult = Schema.Struct({
  threadId: ThreadId,
  pendingRollover: Schema.Boolean,
});
export type OrchestrationV2SetThreadPendingRolloverResult =
  typeof OrchestrationV2SetThreadPendingRolloverResult.Type;

export class OrchestrationV2SetThreadPendingRolloverError extends Schema.TaggedError<OrchestrationV2SetThreadPendingRolloverError>()(
  "OrchestrationV2SetThreadPendingRolloverError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2GetThreadSessionMetricsError extends Schema.TaggedError<OrchestrationV2GetThreadSessionMetricsError>()(
  "OrchestrationV2GetThreadSessionMetricsError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to read thread session metrics.";
  }
}

export const OrchestrationV2GetThreadContextDetailsInput = Schema.Struct({
  threadId: ThreadId,
  forceAudit: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2GetThreadContextDetailsInput =
  typeof OrchestrationV2GetThreadContextDetailsInput.Type;

export const OrchestrationV2ContextSegmentKey = Schema.Literals([
  "base_overhead",
  "tool_outputs",
  "tool_calls",
  "reasoning",
  "conversation",
  "other",
]);
export type OrchestrationV2ContextSegmentKey = typeof OrchestrationV2ContextSegmentKey.Type;

export const OrchestrationV2ContextSegment = Schema.Struct({
  key: OrchestrationV2ContextSegmentKey,
  tokens: NonNegativeInt,
  bytes: NonNegativeInt,
  sharePct: NonNegativeInt,
});
export type OrchestrationV2ContextSegment = typeof OrchestrationV2ContextSegment.Type;

export const OrchestrationV2ContextToolStat = Schema.Struct({
  toolName: Schema.String,
  calls: NonNegativeInt,
  tokens: NonNegativeInt,
  bytes: NonNegativeInt,
});
export type OrchestrationV2ContextToolStat = typeof OrchestrationV2ContextToolStat.Type;

export const OrchestrationV2ContextStepGrowth = Schema.Struct({
  stepIndex: NonNegativeInt,
  inputTokens: NonNegativeInt,
  deltaTokens: Schema.Int,
  cacheReadTokens: Schema.NullOr(NonNegativeInt),
});
export type OrchestrationV2ContextStepGrowth = typeof OrchestrationV2ContextStepGrowth.Type;

export const OrchestrationV2ThreadContextBreakdown = Schema.Struct({
  source: Schema.Literals(["antigravity", "claudeAgent", "codex", "projection"]),
  driver: Schema.NullOr(ProviderDriverKind),
  model: Schema.NullOr(Schema.String),
  usedTokens: NonNegativeInt,
  maxTokens: Schema.NullOr(NonNegativeInt),
  cacheHitPct: Schema.NullOr(NonNegativeInt),
  avgDeltaPerStep: Schema.NullOr(Schema.Int),
  stepCount: NonNegativeInt,
  segments: Schema.Array(OrchestrationV2ContextSegment),
  topTools: Schema.Array(OrchestrationV2ContextToolStat),
  recentGrowth: Schema.Array(OrchestrationV2ContextStepGrowth),
});
export type OrchestrationV2ThreadContextBreakdown =
  typeof OrchestrationV2ThreadContextBreakdown.Type;

export const OrchestrationV2ContextFileEntry = Schema.Struct({
  scope: Schema.Literals(["global", "project"]),
  kind: Schema.Literals(["memory_index", "memory_topic", "instructions", "rules"]),
  displayName: Schema.String,
  path: Schema.String,
  bytes: NonNegativeInt,
  lines: NonNegativeInt,
  estimatedTokens: NonNegativeInt,
  alwaysInjected: Schema.Boolean,
  isUpstreamRepo: Schema.Boolean,
  health: Schema.Literals(["ok", "warn", "bloat"]),
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ContextFileEntry = typeof OrchestrationV2ContextFileEntry.Type;

export const OrchestrationV2ContextFilesSection = Schema.Struct({
  projectRoot: Schema.NullOr(Schema.String),
  fingerprint: Schema.String,
  globalFiles: Schema.Array(OrchestrationV2ContextFileEntry),
  projectFiles: Schema.Array(OrchestrationV2ContextFileEntry),
  globalTotalBytes: NonNegativeInt,
  globalInjectedTokens: NonNegativeInt,
  projectTotalBytes: NonNegativeInt,
  projectInjectedTokens: NonNegativeInt,
  memoryTopicCount: NonNegativeInt,
  memoryTopicTotalBytes: NonNegativeInt,
});
export type OrchestrationV2ContextFilesSection = typeof OrchestrationV2ContextFilesSection.Type;

export const OrchestrationV2ContextAuditSuggestion = Schema.Struct({
  scope: Schema.Literals(["global", "project"]),
  severity: Schema.Literals(["info", "warn", "high"]),
  file: Schema.String,
  action: Schema.String,
  reason: Schema.String,
  estimatedSavings: Schema.NullOr(Schema.String),
});
export type OrchestrationV2ContextAuditSuggestion =
  typeof OrchestrationV2ContextAuditSuggestion.Type;

export const OrchestrationV2ContextFilesAudit = Schema.Struct({
  status: Schema.Literals(["idle", "running", "ready", "error"]),
  fingerprint: Schema.String,
  auditedFingerprint: Schema.NullOr(Schema.String),
  auditedAt: Schema.NullOr(Schema.DateTimeUtc),
  model: Schema.NullOr(Schema.String),
  globalSummary: Schema.NullOr(Schema.String),
  projectSummary: Schema.NullOr(Schema.String),
  suggestions: Schema.Array(OrchestrationV2ContextAuditSuggestion),
  error: Schema.NullOr(Schema.String),
});
export type OrchestrationV2ContextFilesAudit = typeof OrchestrationV2ContextFilesAudit.Type;

export const OrchestrationV2GetThreadContextDetailsResult = Schema.Struct({
  threadId: ThreadId,
  measuredAt: Schema.DateTimeUtc,
  context: OrchestrationV2ThreadContextBreakdown,
  files: OrchestrationV2ContextFilesSection,
  audit: OrchestrationV2ContextFilesAudit,
});
export type OrchestrationV2GetThreadContextDetailsResult =
  typeof OrchestrationV2GetThreadContextDetailsResult.Type;

export class OrchestrationV2GetThreadContextDetailsError extends Schema.TaggedError<OrchestrationV2GetThreadContextDetailsError>()(
  "OrchestrationV2GetThreadContextDetailsError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to read thread context details.";
  }
}
