import { afterEach, expect, it, vi } from "@effect/vitest";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("keeps relay traffic free of telemetry even when an exporter is configured", async () => {
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "example");
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
  vi.stubGlobal("window", { desktopBridge: { getRelayTelemetryEnabled: () => true } });
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchFn);
  const { runtime } = await import("./runtime");
  try {
    expect(
      await runtime.runPromise(
        Effect.succeed("ok").pipe(Effect.withSpan("relay.first-operation"), withRelayClientTracing),
      ),
    ).toBe("ok");
  } finally {
    await runtime.dispose();
  }
  expect(fetchFn).not.toHaveBeenCalled();
});
