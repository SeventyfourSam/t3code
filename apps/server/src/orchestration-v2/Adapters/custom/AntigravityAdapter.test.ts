import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeAntigravityAcpAdapterFlavor, makeAntigravityAdapter } from "../AntigravityAdapter.ts";

const testLayer = Layer.mergeAll(AdapterHarness.testLayer(), NodeServices.layer, NodeCrypto.layer);

describe("AntigravityAdapter custom", () => {
  it.effect("disables thread rollback capability and resolves profile history files", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const makeRuntime = () => makeFakeAcpRuntime().pipe(Effect.map((fake) => fake.runtime));
      const baseOptions = {
        instanceId: ProviderInstanceId.make("antigravity-custom-test"),
        selfInvocation: yield* resolveSelfInvocation(),
        withProcess: <A, E, R>(_stop: Effect.Effect<void>, task: Effect.Effect<A, E, R>) => task,
        defaultModel: Effect.undefined,
        makeRuntime,
      };
      const adapter = yield* makeAntigravityAdapter(baseOptions);
      assert.isFalse((yield* adapter.getCapabilities()).threads.canRollbackThread);

      const flavor = makeAntigravityAcpAdapterFlavor({
        ...baseOptions,
        profileDirectory: "/profiles/agy",
        path,
        random,
        fileSystem,
        host,
      });
      assert.isFalse(flavor.capabilities.threads.canRollbackThread);
      assert.isUndefined(flavor.historyFilesFor?.("not-a-uuid"));
      const files = flavor.historyFilesFor?.("11111111-1111-4111-8111-111111111111");
      assert.isDefined(files);
      assert.isTrue(files!.transcript.endsWith("11111111-1111-4111-8111-111111111111.db"));
      assert.equal(files!.companions?.length, 6);
    }).pipe(Effect.provide(testLayer)),
  );
});
