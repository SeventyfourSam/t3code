import * as Schema from "effect/Schema";

export const TrafficColdStartReason = Schema.Literals([
  "turn",
  "quota_renew",
  "manual_refresh",
  "auth",
  "history_sync",
  "probe",
  "title",
  "other",
]);
export type TrafficColdStartReason = typeof TrafficColdStartReason.Type;

export const TrafficAlertKind = Schema.Literals([
  "idle_violation",
  "budget_hourly",
  "budget_daily",
  "domain_spike",
  "circuit_breaker",
  "manual_diagnosis",
]);
export type TrafficAlertKind = typeof TrafficAlertKind.Type;

export const TrafficAlertSeverity = Schema.Literals(["info", "warn", "critical"]);
export type TrafficAlertSeverity = typeof TrafficAlertSeverity.Type;

export const TrafficSnapshotInput = Schema.Struct({
  windowHours: Schema.optional(Schema.Finite),
});
export type TrafficSnapshotInput = typeof TrafficSnapshotInput.Type;

export const TrafficCollectorStatus = Schema.Struct({
  connected: Schema.Boolean,
  endpoint: Schema.String,
  lastSampleAt: Schema.NullOr(Schema.String),
  activeConnections: Schema.Number,
  error: Schema.NullOr(Schema.String),
});
export type TrafficCollectorStatus = typeof TrafficCollectorStatus.Type;

export const TrafficIdleState = Schema.Struct({
  isIdle: Schema.Boolean,
  activeRuns: Schema.Number,
  idleSinceAt: Schema.NullOr(Schema.String),
});
export type TrafficIdleState = typeof TrafficIdleState.Type;

export const TrafficPolicySummary = Schema.Struct({
  enabled: Schema.Boolean,
  meteredProxies: Schema.Array(Schema.String),
  hourlyBudgetBytes: Schema.Number,
  dailyBudgetBytes: Schema.Number,
  domainSpikeBytes: Schema.Number,
});
export type TrafficPolicySummary = typeof TrafficPolicySummary.Type;

export const TrafficKpis = Schema.Struct({
  meteredBytes: Schema.Number,
  meteredUploadBytes: Schema.Number,
  meteredDownloadBytes: Schema.Number,
  meteredBudgetBytes: Schema.Number,
  t3ActiveBytes: Schema.Number,
  t3IdleBytes: Schema.Number,
  externalMeteredBytes: Schema.Number,
  totalBytes: Schema.Number,
  coldStartCount: Schema.Number,
  idleViolationCount: Schema.Number,
  openAlertCount: Schema.Number,
});
export type TrafficKpis = typeof TrafficKpis.Type;

export const TrafficTimelineBucket = Schema.Struct({
  bucketStartMs: Schema.Number,
  t3ActiveBytes: Schema.Number,
  externalMeteredBytes: Schema.Number,
  t3IdleBytes: Schema.Number,
  otherBytes: Schema.Number,
  coldStarts: Schema.Number,
  idleViolations: Schema.Number,
});
export type TrafficTimelineBucket = typeof TrafficTimelineBucket.Type;

export const TrafficDomainRow = Schema.Struct({
  host: Schema.String,
  proxy: Schema.String,
  metered: Schema.Boolean,
  uploadBytes: Schema.Number,
  downloadBytes: Schema.Number,
  totalBytes: Schema.Number,
  connections: Schema.Number,
  processes: Schema.Array(Schema.String),
});
export type TrafficDomainRow = typeof TrafficDomainRow.Type;

export const TrafficProcessRow = Schema.Struct({
  process: Schema.String,
  isT3: Schema.Boolean,
  proxy: Schema.String,
  metered: Schema.Boolean,
  uploadBytes: Schema.Number,
  downloadBytes: Schema.Number,
  totalBytes: Schema.Number,
  connections: Schema.Number,
});
export type TrafficProcessRow = typeof TrafficProcessRow.Type;

export const TrafficColdStartRecord = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  provider: Schema.String,
  reason: TrafficColdStartReason,
  threadId: Schema.NullOr(Schema.String),
  isIdle: Schema.Boolean,
  whitelisted: Schema.Boolean,
  durationMs: Schema.NullOr(Schema.Number),
  detail: Schema.NullOr(Schema.String),
});
export type TrafficColdStartRecord = typeof TrafficColdStartRecord.Type;

export const TrafficTrippedThread = Schema.Struct({
  threadId: Schema.String,
  trippedAt: Schema.Number,
  reason: Schema.String,
  count: Schema.Number,
});
export type TrafficTrippedThread = typeof TrafficTrippedThread.Type;

export const TrafficAlertRecord = Schema.Struct({
  id: Schema.Number,
  createdAt: Schema.Number,
  kind: TrafficAlertKind,
  severity: TrafficAlertSeverity,
  title: Schema.String,
  summary: Schema.String,
  rootCause: Schema.NullOr(Schema.String),
  advice: Schema.Array(Schema.String),
  shouldNotify: Schema.Boolean,
  notifiedAt: Schema.NullOr(Schema.Number),
  acknowledgedAt: Schema.NullOr(Schema.Number),
  model: Schema.NullOr(Schema.String),
});
export type TrafficAlertRecord = typeof TrafficAlertRecord.Type;

export const TrafficSnapshot = Schema.Struct({
  generatedAt: Schema.String,
  windowHours: Schema.Number,
  collector: TrafficCollectorStatus,
  idleState: TrafficIdleState,
  policy: TrafficPolicySummary,
  kpis: TrafficKpis,
  timeline: Schema.Array(TrafficTimelineBucket),
  topDomains: Schema.Array(TrafficDomainRow),
  topProcesses: Schema.Array(TrafficProcessRow),
  coldStarts: Schema.Array(TrafficColdStartRecord),
  trippedThreads: Schema.Array(TrafficTrippedThread),
  alerts: Schema.Array(TrafficAlertRecord),
});
export type TrafficSnapshot = typeof TrafficSnapshot.Type;

export const TrafficDiagnoseInput = Schema.Struct({
  windowHours: Schema.optional(Schema.Finite),
});
export type TrafficDiagnoseInput = typeof TrafficDiagnoseInput.Type;

export const TrafficAcknowledgeAlertsInput = Schema.Struct({
  alertId: Schema.optional(Schema.Finite),
});
export type TrafficAcknowledgeAlertsInput = typeof TrafficAcknowledgeAlertsInput.Type;

export const TrafficAcknowledgeAlertsResult = Schema.Struct({
  acknowledgedCount: Schema.Number,
});
export type TrafficAcknowledgeAlertsResult = typeof TrafficAcknowledgeAlertsResult.Type;

export const TrafficResetCircuitBreakerInput = Schema.Struct({
  threadId: Schema.optional(Schema.String),
});
export type TrafficResetCircuitBreakerInput = typeof TrafficResetCircuitBreakerInput.Type;

export const TrafficResetCircuitBreakerResult = Schema.Struct({
  resetCount: Schema.Number,
});
export type TrafficResetCircuitBreakerResult = typeof TrafficResetCircuitBreakerResult.Type;

export class TrafficOperationError extends Schema.TaggedError<TrafficOperationError>()(
  "TrafficOperationError",
  {
    message: Schema.String,
  },
) {}
