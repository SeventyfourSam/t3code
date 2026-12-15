/**
 * Fork privacy kill-switch imported by `apps/web/src/observability/clientTracing.ts` to short-circuit
 * browser OpenTelemetry tracing initialization without altering upstream observability plumbing.
 */
export const CLIENT_TRACING_DISABLED = true;
