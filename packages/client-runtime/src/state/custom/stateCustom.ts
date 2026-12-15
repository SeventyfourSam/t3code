/**
 * Client-runtime Effect Atom factories and token-usage field extractor for custom RPCs (session
 * metrics, context details, thread translation, traffic monitor). Hooked into upstream
 * `state/contextWindow.ts`, `state/orchestration.ts`, and `state/server.ts`.
 */
import * as C from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import type { EnvironmentUnaryRpcTag } from "../../rpc/client.ts";
import {
  createEnvironmentRpcCommand as cmd,
  createEnvironmentRpcQueryAtomFamily as qry,
  createEnvironmentRpcSubscriptionAtomFamily as sub,
} from "../runtime.ts";

const fin = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export const customContextWindowFields = (
  a?: Partial<C.OrchestrationV2ProviderTurnTokenUsage | C.ThreadTokenUsageSnapshot> | null,
  b?: Partial<C.ThreadTokenUsageSnapshot> | null,
) => ({
  activeImageCount: fin(a?.activeImageCount) ?? fin(b?.activeImageCount),
  activeImageBytes: fin(a?.activeImageBytes) ?? fin(b?.activeImageBytes),
  effectiveLimitTokens: fin(a?.effectiveLimitTokens) ?? fin(b?.effectiveLimitTokens),
  compactionAdvice: a?.compactionAdvice ?? b?.compactionAdvice ?? null,
  metricThresholds: a?.metricThresholds ?? b?.metricThresholds ?? null,
});

type Rt<R, E> = Atom.AtomRuntime<EnvironmentRegistry | R, E>;
const { ORCHESTRATION_V2_WS_METHODS: O, WS_METHODS: W } = C;
const mk = <R, E>(rt: Rt<R, E>, scope: string) => {
  const lbl = (name: string) => `environment-data:${scope}:${name}`;
  return {
    c: <T extends EnvironmentUnaryRpcTag>(name: string, tag: T) =>
      cmd(rt, { label: lbl(name), tag }),
    q: <T extends Exclude<EnvironmentUnaryRpcTag, C.ClientGuardedRpcTag>>(
      name: string,
      tag: T,
      staleTimeMs: number,
      idleTtlMs?: number,
    ) => qry(rt, { label: lbl(name), tag, staleTimeMs, ...(idleTtlMs ? { idleTtlMs } : {}) }),
  };
};

export const createCustomOrchestrationAtoms = <R, E>(rt: Rt<R, E>) => {
  const { q, c } = mk(rt, "orchestration");
  return {
    threadSessionMetrics: q("thread-session-metrics", O.getThreadSessionMetrics, 5_000, 30_000),
    setThreadPendingRollover: c("set-thread-pending-rollover", O.setThreadPendingRollover),
    threadContextDetails: q("thread-context-details", O.getThreadContextDetails, 3_000, 30_000),
    reanalyzeThreadContextFiles: c("reanalyze-thread-context-files", O.getThreadContextDetails),
  };
};

// `idleTtlMs: 0` tears down the translation observe stream immediately on unmount so unmounted
// rows do not keep redundant server subscriptions open.
export const createCustomOrchestrationV2Atoms = <R, E>(rt: Rt<R, E>) => ({
  translation: sub(rt, {
    label: "environment-data:orchestration-v2:translation",
    tag: W.threadTranslationObserve,
    idleTtlMs: 0,
  }),
  controlTranslation: cmd(rt, {
    label: "environment-data:orchestration-v2:translation-control",
    tag: W.threadTranslationControl,
  }),
});

export const createCustomServerAtoms = <R, E>(rt: Rt<R, E>) => {
  const { q, c } = mk(rt, "server");
  return {
    trafficSnapshot: q("traffic-snapshot", W.serverGetTrafficSnapshot, 5_000),
    // `singleFlight` per environment coalesces concurrent manual diagnosis clicks into one LLM call.
    diagnoseTraffic: cmd(rt, {
      label: "environment-data:server:diagnose-traffic",
      tag: W.serverDiagnoseTraffic,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    acknowledgeTrafficAlerts: c("acknowledge-traffic-alerts", W.serverAcknowledgeTrafficAlerts),
    resetTrafficCircuitBreaker: c(
      "reset-traffic-circuit-breaker",
      W.serverResetTrafficCircuitBreaker,
    ),
  };
};
