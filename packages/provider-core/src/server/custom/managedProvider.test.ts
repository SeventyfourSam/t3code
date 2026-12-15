import { describe, it, assert } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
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
  ReadSubscriptionQuota,
} from "../managedProvider.ts";

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",
    executable: "npm",
    args: ["install", "-g", "@openai/codex@latest"],
    lockKey: "npm-global",
  },
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const layerAlwaysRunTest = Layer.succeed(
  ProviderHost.ProviderHost,
  ProviderHost.ProviderHost.of({
    compatibility: () => Effect.undefined,
    paths: {
      cwd: process.cwd(),
      baseDir: "/t3",
      stateDir: "/t3/userdata",
      providerStatusCacheDir: "/t3/caches",
      attachmentsDir: "/t3/userdata/attachments",
    },
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(true),
    resolveAttachmentPath: () => null,
    credentials: () => Effect.die("unused"),
  }),
);

describe("makeManagedServerProvider (custom)", () => {
  it.effect(
    "combines startup quota with discovery once and skips quota on later idle health checks",
    () =>
      Effect.gen(function* () {
        const probes: boolean[] = [];
        const checked = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            probes.push(yield* ReadSubscriptionQuota);
            yield* Deferred.succeed(checked, undefined);
            return refreshedSnapshot;
          }),
          supportsUsageRefresh: true,
          refreshInterval: "1 second",
        });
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
        Effect.provideService(ClaimStartupQuota, (id) => id === initialSnapshot.instanceId),
        Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer())),
      ),
  );

  it.effect(
    "uses native windows after a failed quota probe and retains them until a newer reading",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const failedLimits = {
            checkedAt: "2026-04-10T00:00:01.000Z",
            windows: [],
            unavailable: { reason: "probeFailed", message: "Usage probe timed out." },
          } as const;
          const probeSnapshot = yield* Ref.make<ServerProvider>({
            ...refreshedSnapshot,
            usageLimits: failedLimits,
          });
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.get(probeSnapshot),
            refreshOnInterval: false,
          });
          yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

          const weekly = {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 20,
          } as const;
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:02.000Z",
            windows: [weekly],
          });
          const partial = yield* provider.getSnapshot;
          assert.deepStrictEqual(partial.usageLimits, {
            checkedAt: "2026-04-10T00:00:02.000Z",
            windows: [weekly],
          });
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:03.000Z",
            windows: [{ ...weekly }],
          });
          assert.strictEqual(yield* provider.getSnapshot, partial);
          assert.deepStrictEqual((yield* provider.refresh).usageLimits, partial.usageLimits);

          const completeLimits = {
            checkedAt: "2026-04-10T00:00:04.000Z",
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
              { ...weekly, usedPercent: 25 },
            ],
          } as const;
          yield* Ref.set(probeSnapshot, { ...refreshedSnapshot, usageLimits: completeLimits });
          assert.deepStrictEqual((yield* provider.refresh).usageLimits, completeLimits);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
});
