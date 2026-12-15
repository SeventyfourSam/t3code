import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { makeDpopKey } from "../dpop.testkit.ts";
import * as EnvironmentAuth from "../EnvironmentAuth.ts";
import * as ServerSecretStore from "../ServerSecretStore.ts";
import * as SessionStore from "../SessionStore.ts";

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (c) => ({
        ...c,
        mode: "web" as const,
        host: "192.168.1.50",
        port: 13_773,
      })),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-custom-" }))),
  ),
);
const meta = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))(
  "EnvironmentAuth custom persistent pairing",
  (it) => {
    it.effect("keeps pairing-link DPoP and bearer sessions valid until explicitly revoked", () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const admin = yield* auth.issueSession({ label: "Owner" });
        const [key, other] = [makeDpopKey(), makeDpopKey()];
        const pair = (thumb?: string) =>
          auth
            .issuePairingCredential({ scopes: ["orchestration:read"] })
            .pipe(
              Effect.flatMap((p) =>
                auth.exchangeBootstrapCredentialForAccessToken(
                  p.credential,
                  undefined,
                  meta,
                  thumb ? { proofKeyThumbprint: thumb } : undefined,
                ),
              ),
            );
        const expiryOf = (sid: string) =>
          auth
            .listClientSessions(admin.sessionId)
            .pipe(
              Effect.map((l) => l.find((s) => s.sessionId === sid)?.expiresAt.epochMilliseconds),
            );
        const refused = (token: string, thumb: string) =>
          auth.renewAccessToken(token, thumb, Effect.die("Invalid credentials")).pipe(Effect.flip);

        const deadline = Date.parse("9999-12-31T23:59:59.999Z");
        const paired = yield* pair(key.thumbprint);
        expect(paired.expires_in).toBe(3600);
        const { sessionId } = yield* sessions.verify(paired.access_token);
        expect(yield* expiryOf(sessionId)).toBe(deadline);

        yield* TestClock.adjust("20 days");
        const replay = new EnvironmentAuth.ServerAuthInvalidCredentialError({
          dpopFailureReason: "replay",
        });
        expect(
          yield* auth
            .renewAccessToken(paired.access_token, key.thumbprint, Effect.fail(replay))
            .pipe(Effect.flip),
        ).toBe(replay);
        expect(yield* expiryOf(sessionId)).toBe(deadline);

        const renewed = yield* auth.renewAccessToken(
          paired.access_token,
          key.thumbprint,
          Effect.void,
        );
        expect(renewed.scope).toBe("orchestration:read");
        expect((yield* sessions.verify(renewed.access_token)).sessionId).toBe(sessionId);
        expect(yield* expiryOf(sessionId)).toBe(deadline);
        expect((yield* refused(renewed.access_token, other.thumbprint))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );

        const bearer = yield* pair();
        expect((yield* refused(bearer.access_token, key.thumbprint))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        expect(yield* auth.revokeClientSession(admin.sessionId, sessionId)).toBe(true);
        expect(yield* refused(renewed.access_token, key.thumbprint)).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_revoked",
        });

        const idle = yield* pair(key.thumbprint);
        yield* TestClock.adjust("400 days");
        expect(
          (yield* auth.renewAccessToken(idle.access_token, key.thumbprint, Effect.void)).expires_in,
        ).toBe(3600);
        expect((yield* sessions.verify(bearer.access_token)).subject).toBe("one-time-token");
      }).pipe(Effect.provide(layerAuth)),
    );
  },
);
