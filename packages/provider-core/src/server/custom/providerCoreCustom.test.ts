import { assert, describe, expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderHost from "../ProviderHost.ts";
import {
  ClaimStartupQuota,
  makeManagedServerProvider,
  PeriodicProviderHealthRefresh,
  ReadSubscriptionQuota,
} from "../managedProvider.ts";
import { t3AcpPromptWithInstructions } from "../orchestrationInstructions.ts";
import { applyUsageLimitsUpdate } from "../usageLimits.ts";

const driver = C.ProviderDriverKind.make("codex");
const instanceId = C.ProviderInstanceId.make("codex");
const ts = (s: number) => `2026-04-10T00:00:0${s}.000Z`;
const baseSnap: C.ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: ts(0),
  models: [],
  slashCommands: [],
  skills: [],
};
const initialSnapshot: C.ServerProvider = {
  ...baseSnap,
  message: "Checking provider availability...",
};
const refreshedSnapshot: C.ServerProvider = {
  ...baseSnap,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: ts(1),
};
const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
  settings: {
    get: Effect.succeed(C.DEFAULT_SERVER_SETTINGS),
    subscribe: Effect.succeed(Stream.empty),
  },
  shouldRunBackgroundWork: () => Effect.succeed(true),
} as unknown as ProviderHost.ProviderHost["Service"]);
const makeProvider = (
  checkProvider: Effect.Effect<C.ServerProvider>,
  extra?: Partial<Parameters<typeof makeManagedServerProvider<{ readonly enabled: boolean }>>[0]>,
) =>
  makeManagedServerProvider<{ readonly enabled: boolean }>({
    resolveMaintenance: () =>
      Effect.succeed({ provider: driver, packageName: "@openai/codex", update: null }),
    getSettings: Effect.succeed({ enabled: true }),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => Effect.succeed(initialSnapshot),
    checkProvider,
    ...extra,
  });
const weekly = { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20 } as const;
const session = { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 } as const;

describe("makeManagedServerProvider (custom)", () => {
  it.effect(
    "combines startup quota with discovery once and skips quota on later idle health checks",
    () =>
      Effect.gen(function* () {
        const probes: boolean[] = [];
        const checked = yield* Deferred.make<void>();
        const provider = yield* makeProvider(
          Effect.gen(function* () {
            probes.push(yield* ReadSubscriptionQuota);
            yield* Deferred.succeed(checked, undefined);
            return refreshedSnapshot;
          }),
          { supportsUsageRefresh: true, refreshInterval: "1 second" },
        );
        yield* Deferred.await(checked);
        yield* TestClock.adjust("4 seconds");
        assert.isAbove(probes.length, 1);
        assert.deepEqual(probes.filter(Boolean), [true]);
        assert.isTrue(probes[0]);
        yield* provider.refreshUsage!();
        assert.equal(probes.filter(Boolean).length, 2);
        yield* TestClock.adjust("3 seconds");
        assert.equal(probes.filter(Boolean).length, 2);
      }).pipe(
        Effect.scoped,
        Effect.provideService(ClaimStartupQuota, (id) => id === instanceId),
        Effect.provide(Layer.mergeAll(hostLayer, TestClock.layer())),
      ),
  );
  it.effect(
    "skips periodic health checks when PeriodicProviderHealthRefresh is false while keeping startup and manual refresh",
    () =>
      Effect.gen(function* () {
        let probeCount = 0;
        const checked = yield* Deferred.make<void>();
        const provider = yield* makeProvider(
          Effect.gen(function* () {
            probeCount += 1;
            yield* Deferred.succeed(checked, undefined);
            return refreshedSnapshot;
          }),
          { refreshInterval: "1 second" },
        );
        yield* Deferred.await(checked);
        assert.equal(probeCount, 1);
        yield* TestClock.adjust("10 seconds");
        assert.equal(probeCount, 1);
        yield* provider.refresh;
        assert.equal(probeCount, 2);
      }).pipe(
        Effect.scoped,
        Effect.provideService(PeriodicProviderHealthRefresh, false),
        Effect.provide(Layer.mergeAll(hostLayer, TestClock.layer())),
      ),
  );
  it.effect(
    "uses native windows after a failed quota probe and retains them until a newer reading",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const probe = yield* Ref.make<C.ServerProvider>({
            ...refreshedSnapshot,
            usageLimits: {
              checkedAt: ts(1),
              windows: [],
              unavailable: { reason: "probeFailed", message: "Usage probe timed out." },
            },
          });
          const provider = yield* makeProvider(Ref.get(probe), {
            haveSettingsChanged: (a, b) => a.enabled !== b.enabled,
            refreshOnInterval: false,
          });
          yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
          yield* provider.applyUsageLimits({ checkedAt: ts(2), windows: [weekly] });
          const partial = yield* provider.getSnapshot;
          assert.deepStrictEqual(partial.usageLimits, { checkedAt: ts(2), windows: [weekly] });
          yield* provider.applyUsageLimits({ checkedAt: ts(3), windows: [{ ...weekly }] });
          assert.strictEqual(yield* provider.getSnapshot, partial);
          assert.deepStrictEqual((yield* provider.refresh).usageLimits, partial.usageLimits);
          const complete = {
            checkedAt: ts(4),
            windows: [session, { ...weekly, usedPercent: 25 }],
          } as const;
          yield* Ref.set(probe, { ...refreshedSnapshot, usageLimits: complete });
          assert.deepStrictEqual((yield* provider.refresh).usageLimits, complete);
        }),
      ).pipe(Effect.provide(hostLayer)),
  );
});
describe("applyUsageLimitsUpdate (custom)", () => {
  const checkedAt = "2026-09-03T12:00:00.000Z";
  const s40 = {
    ...session,
    usedPercent: 40,
    windowDurationMins: 300,
    resetsAt: "2026-09-03T14:00:00.000Z",
  } as const;
  const wk = { ...weekly, windowDurationMins: 10_080 } as const;
  const published = { checkedAt, windows: [s40, wk] };
  type Opts = Parameters<typeof applyUsageLimitsUpdate>[0];
  const upd = (previous: Opts["previous"], windows: Opts["update"]["windows"], at = checkedAt) =>
    applyUsageLimitsUpdate({ previous, checkedAt: at, update: { windows } });
  it("leaves an unsupported account and an empty update alone", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(upd(unsupported, [s40])).toBe(unsupported);
    expect(upd(published, [])).toBe(published);
  });
  it("publishes the windows supplied by a first sparse update", () => {
    expect(upd(undefined, [wk])).toEqual({ checkedAt, windows: [wk] });
  });
  it("preserves reset credits and a $0 cap when a streamed window update changes usage", () => {
    const resetCredits = { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" };
    const at = "2026-09-03T12:00:05.000Z";
    const s55 = { ...s40, usedPercent: 55 };
    expect(upd({ ...published, resetCredits, zeroSpendCap: true }, [s55], at)).toEqual({
      checkedAt: at,
      windows: [s55, wk],
      resetCredits,
      zeroSpendCap: true,
    });
  });
});
describe("T3 ACP instructions (custom)", () => {
  it("omits ACP terminal fallback on native HTTP MCP and browser notes without browser access", () => {
    const render = (hasBrowserTools: boolean, hasNativeHttpMcp: boolean) =>
      t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools,
          hasNativeHttpMcp,
        },
      });
    for (const s of ["ACP fallback:", "## T3 Code browser"]) {
      assert.notInclude(render(false, true), s);
      assert.include(render(true, false), s);
    }
  });
});
