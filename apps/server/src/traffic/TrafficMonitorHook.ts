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

export function registerTrafficMonitorHook(target: TrafficMonitorHookTarget | null): void {
  activeHook = target;
}

export function reportTrafficColdStart(input: ReportTrafficColdStartInput): void {
  try {
    activeHook?.recordColdStart(input);
  } catch {
    // Monitoring hooks must never break provider operations.
  }
}

export function isTrafficThreadCircuitTripped(threadId: string): boolean {
  try {
    return activeHook?.isThreadCircuitTripped(threadId) ?? false;
  } catch {
    return false;
  }
}
