/**
 * Process-global callback bridge decoupling low-level drivers and sync workers from `TrafficMonitorService`'s Effect layer.
 * Registered by `TrafficMonitorService.ts` on startup/teardown; invoked by `NativeBoundThreadSync.ts` and `antigravityQuotaDriver.ts`.
 * Fails open (swallows hook exceptions and reports circuits untripped) whenever traffic monitoring is inactive.
 */
import type { TrafficColdStartReason } from "@t3tools/contracts";

export interface ReportTrafficColdStartInput {
  readonly provider: string;
  readonly reason: TrafficColdStartReason;
  readonly threadId?: string | null;
  readonly durationMs?: number | null;
  readonly detail?: string | null;
}

export interface TrafficMonitorHookTarget {
  readonly recordColdStart: (input: ReportTrafficColdStartInput) => void;
  readonly isThreadCircuitTripped: (threadId: string) => boolean;
}

let activeHook: TrafficMonitorHookTarget | null = null;
export const registerTrafficMonitorHook = (target: TrafficMonitorHookTarget | null) => {
  activeHook = target;
};
export const reportTrafficColdStart = (input: ReportTrafficColdStartInput) => {
  try {
    activeHook?.recordColdStart(input);
  } catch {}
};
export const isTrafficThreadCircuitTripped = (threadId: string) => {
  try {
    return activeHook?.isThreadCircuitTripped(threadId) ?? false;
  } catch {
    return false;
  }
};
