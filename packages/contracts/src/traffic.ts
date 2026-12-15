/**
 * Schemas for the custom Mihomo/metered-proxy traffic monitor, cold-start audit, idle circuit
 * breaker, and diagnostic alert feed. Re-exported from `index.ts`, registered in
 * `custom/rpcCustom.ts`, and consumed by `apps/server` traffic services and web `TrafficPage.tsx`.
 */
import * as Schema from "effect/Schema";
import * as D from "./custom/schemaDsl.ts";

export const TrafficColdStartReason = D.lit(
  "turn quota_renew manual_refresh auth history_sync probe title other",
);
export type TrafficColdStartReason = typeof TrafficColdStartReason.Type;
export const TrafficAlertKind = D.lit(
  "idle_violation budget_hourly budget_daily domain_spike circuit_breaker manual_diagnosis",
);
export type TrafficAlertKind = typeof TrafficAlertKind.Type;
export const TrafficAlertSeverity = D.lit("info warn critical");
export type TrafficAlertSeverity = typeof TrafficAlertSeverity.Type;
export const TrafficSnapshotInput = D.S({ windowHours: D.opt(Schema.Finite) });
export type TrafficSnapshotInput = typeof TrafficSnapshotInput.Type;
export const TrafficCollectorStatus = D.S({
  connected: D.Bool,
  endpoint: D.Str,
  activeConnections: D.Num,
  ...D.f(D.NStr, "lastSampleAt error"),
});
export type TrafficCollectorStatus = typeof TrafficCollectorStatus.Type;
export const TrafficIdleState = D.S({ isIdle: D.Bool, activeRuns: D.Num, idleSinceAt: D.NStr });
export type TrafficIdleState = typeof TrafficIdleState.Type;
export const TrafficPolicySummary = D.S({
  enabled: D.Bool,
  meteredProxies: D.arr(D.Str),
  ...D.f(D.Num, "hourlyBudgetBytes dailyBudgetBytes domainSpikeBytes"),
});
export type TrafficPolicySummary = typeof TrafficPolicySummary.Type;
export const TrafficKpis = D.S(
  D.f(
    D.Num,
    "meteredBytes meteredUploadBytes meteredDownloadBytes meteredBudgetBytes t3ActiveBytes t3IdleBytes externalMeteredBytes totalBytes coldStartCount idleViolationCount openAlertCount",
  ),
);
export type TrafficKpis = typeof TrafficKpis.Type;
export const TrafficTimelineBucket = D.S(
  D.f(
    D.Num,
    "bucketStartMs t3ActiveBytes externalMeteredBytes t3IdleBytes otherBytes coldStarts idleViolations",
  ),
);
export type TrafficTimelineBucket = typeof TrafficTimelineBucket.Type;
const TrafficRowCommon = {
  proxy: D.Str,
  metered: D.Bool,
  ...D.f(D.Num, "uploadBytes downloadBytes totalBytes connections"),
};
export const TrafficDomainRow = D.S({ host: D.Str, ...TrafficRowCommon, processes: D.arr(D.Str) });
export type TrafficDomainRow = typeof TrafficDomainRow.Type;
export const TrafficProcessRow = D.S({ process: D.Str, isT3: D.Bool, ...TrafficRowCommon });
export type TrafficProcessRow = typeof TrafficProcessRow.Type;
export const TrafficColdStartRecord = D.S({
  provider: D.Str,
  reason: TrafficColdStartReason,
  durationMs: D.NNum,
  ...D.f(D.Num, "id at"),
  ...D.f(D.NStr, "threadId detail"),
  ...D.f(D.Bool, "isIdle whitelisted"),
});
export type TrafficColdStartRecord = typeof TrafficColdStartRecord.Type;
export const TrafficTrippedThread = D.S({
  ...D.f(D.Str, "threadId reason"),
  ...D.f(D.Num, "trippedAt count"),
});
export type TrafficTrippedThread = typeof TrafficTrippedThread.Type;
export const TrafficAlertRecord = D.S({
  kind: TrafficAlertKind,
  severity: TrafficAlertSeverity,
  advice: D.arr(D.Str),
  shouldNotify: D.Bool,
  ...D.f(D.Num, "id createdAt"),
  ...D.f(D.Str, "title summary"),
  ...D.f(D.NStr, "rootCause model"),
  ...D.f(D.NNum, "notifiedAt acknowledgedAt"),
});
export type TrafficAlertRecord = typeof TrafficAlertRecord.Type;
export const TrafficSnapshot = D.S({
  generatedAt: D.Str,
  windowHours: D.Num,
  collector: TrafficCollectorStatus,
  idleState: TrafficIdleState,
  policy: TrafficPolicySummary,
  kpis: TrafficKpis,
  timeline: D.arr(TrafficTimelineBucket),
  topDomains: D.arr(TrafficDomainRow),
  topProcesses: D.arr(TrafficProcessRow),
  coldStarts: D.arr(TrafficColdStartRecord),
  trippedThreads: D.arr(TrafficTrippedThread),
  alerts: D.arr(TrafficAlertRecord),
});
export type TrafficSnapshot = typeof TrafficSnapshot.Type;
export const TrafficDiagnoseInput = TrafficSnapshotInput;
export type TrafficDiagnoseInput = typeof TrafficDiagnoseInput.Type;
export const TrafficAcknowledgeAlertsInput = D.S({ alertId: D.opt(Schema.Finite) });
export type TrafficAcknowledgeAlertsInput = typeof TrafficAcknowledgeAlertsInput.Type;
export const TrafficAcknowledgeAlertsResult = D.S({ acknowledgedCount: D.Num });
export type TrafficAcknowledgeAlertsResult = typeof TrafficAcknowledgeAlertsResult.Type;
export const TrafficResetCircuitBreakerInput = D.S({ threadId: D.opt(D.Str) });
export type TrafficResetCircuitBreakerInput = typeof TrafficResetCircuitBreakerInput.Type;
export const TrafficResetCircuitBreakerResult = D.S({ resetCount: D.Num });
export type TrafficResetCircuitBreakerResult = typeof TrafficResetCircuitBreakerResult.Type;
export class TrafficOperationError extends Schema.TaggedError<TrafficOperationError>()(
  "TrafficOperationError",
  { message: D.Str },
) {}
