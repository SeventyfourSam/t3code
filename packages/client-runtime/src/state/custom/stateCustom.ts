import {
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../runtime.ts";

const asFiniteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export function customContextWindowFields(
  primary?: Partial<OrchestrationV2ProviderTurnTokenUsage | ThreadTokenUsageSnapshot> | null,
  fallback?: Partial<ThreadTokenUsageSnapshot> | null,
) {
  return {
    activeImageCount:
      asFiniteNumber(primary?.activeImageCount) ?? asFiniteNumber(fallback?.activeImageCount),
    activeImageBytes:
      asFiniteNumber(primary?.activeImageBytes) ?? asFiniteNumber(fallback?.activeImageBytes),
    effectiveLimitTokens:
      asFiniteNumber(primary?.effectiveLimitTokens) ??
      asFiniteNumber(fallback?.effectiveLimitTokens),
    compactionAdvice: primary?.compactionAdvice ?? fallback?.compactionAdvice ?? null,
    metricThresholds: primary?.metricThresholds ?? fallback?.metricThresholds ?? null,
  };
}

export function createCustomOrchestrationAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    threadSessionMetrics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-session-metrics",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadSessionMetrics,
      staleTimeMs: 5_000,
      idleTtlMs: 30_000,
    }),
    setThreadPendingRollover: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:set-thread-pending-rollover",
      tag: ORCHESTRATION_V2_WS_METHODS.setThreadPendingRollover,
    }),
    threadContextDetails: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-context-details",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadContextDetails,
      staleTimeMs: 3_000,
      idleTtlMs: 30_000,
    }),
    reanalyzeThreadContextFiles: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:reanalyze-thread-context-files",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadContextDetails,
    }),
  };
}

export function createCustomOrchestrationV2Atoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    translation: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:orchestration-v2:translation",
      tag: WS_METHODS.threadTranslationObserve,
      idleTtlMs: 0,
    }),
    controlTranslation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration-v2:translation-control",
      tag: WS_METHODS.threadTranslationControl,
    }),
  };
}

export function createCustomServerAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    trafficSnapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:traffic-snapshot",
      tag: WS_METHODS.serverGetTrafficSnapshot,
      staleTimeMs: 5_000,
    }),
    diagnoseTraffic: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:diagnose-traffic",
      tag: WS_METHODS.serverDiagnoseTraffic,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    acknowledgeTrafficAlerts: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acknowledge-traffic-alerts",
      tag: WS_METHODS.serverAcknowledgeTrafficAlerts,
    }),
    resetTrafficCircuitBreaker: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:reset-traffic-circuit-breaker",
      tag: WS_METHODS.serverResetTrafficCircuitBreaker,
    }),
  };
}
