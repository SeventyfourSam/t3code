/**
 * Driver glue wiring direct Antigravity quota probing, OAuth token renewal, and native history deletion into `AntigravityDriver.ts`.
 * Hooked by `provider/Drivers/AntigravityDriver.ts`; delegates quota fetches to `antigravityQuota.ts` and deletion to `antigravityAcpCustom.ts`.
 * Caches CLI `--version` per `(executablePath, mtime)` and reports disposable renewal cold starts to `TrafficMonitorHook.ts`.
 */
import * as C from "@t3tools/contracts";
import {
  parseCliVersionResult,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { FetchHttpClient } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { reportTrafficColdStart } from "../../traffic/TrafficMonitorHook.ts";
import { ProviderDriverError } from "../Errors.ts";
import { deleteAntigravityHistory } from "../acp/custom/antigravityAcpCustom.ts";
import { antigravityAccountEmail, readAntigravityQuota } from "../antigravityQuota.ts";

export type AntigravityQuotaProbeResult = C.ServerProviderUsageLimits & {
  readonly cliEmail?: string | undefined;
};

export function makeCustomAntigravityQuotaProbe<E1, E2, E3, E4>(i: {
  readonly driver: C.ProviderDriverKind;
  readonly instanceId: C.ProviderInstanceId;
  readonly platform: NodeJS.Platform;
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly binaryPath: string;
  readonly processEnvironment: NodeJS.ProcessEnv;
  readonly resolveBinary: (
    p: string,
    env: NodeJS.ProcessEnv,
  ) => Effect.Effect<{ readonly executablePath: string; readonly version: string | null }, E1>;
  readonly prepareSpawn: (
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => Effect.Effect<
    { readonly spawn: { readonly command: string; readonly env?: NodeJS.ProcessEnv } },
    E2,
    Scope.Scope
  >;
  readonly startDisposableRuntime: Effect.Effect<void, E3, Scope.Scope>;
  readonly withAuthProcess: (
    close: Effect.Effect<void>,
    eff: Effect.Effect<void, E3, Scope.Scope>,
  ) => Effect.Effect<void, E4, Scope.Scope>;
  readonly fallbackProbe: Effect.Effect<AntigravityQuotaProbeResult>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}): Effect.Effect<AntigravityQuotaProbeResult> {
  const { fileSystem: fs, path, spawner, processEnvironment: env } = i;
  let lastBin: { path: string; modified: number; version: string } | undefined;

  // Cache `--version` by `(binaryPath, mtime)` so periodic quota polls skip spawning the CLI when unchanged.
  const quotaVersion = Effect.gen(function* () {
    const exec = yield* i.resolveBinary(i.binaryPath, env);
    if (exec.version) return exec.version;
    const bin = exec.executablePath;
    const modified = Option.getOrUndefined((yield* fs.stat(bin)).mtime)?.getTime();
    if (lastBin?.path === bin && lastBin.modified === modified) return lastBin.version;
    const cmd = yield* resolveSpawnCommand(bin, ["--version"], { env });
    const res = yield* spawnAndCollect(
      bin,
      ChildProcess.make(cmd.command, cmd.args, { shell: cmd.shell, env, extendEnv: false }),
      { maxStdoutBytes: 4096 },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeout("10 seconds"),
    );
    const version = parseCliVersionResult(res);
    if (version && modified !== undefined) lastBin = { path: bin, modified, version };
    return version;
  }).pipe(Effect.orElseSucceed(() => null));

  const credPath = path.join(i.profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  // ACP and print mode share the macOS keychain, but use separate file logins.
  const readKeyringQuota =
    i.platform === "darwin" && i.instanceId === C.defaultInstanceIdForDriver(i.driver)
      ? Effect.gen(function* () {
          if (
            yield* fs.exists(
              path.join(i.userHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
            )
          )
            return undefined;
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-quota-" });
          const { spawn } = yield* i.prepareSpawn(cwd, env);
          const res = yield* spawnAndCollect(
            spawn.command,
            ChildProcess.make(spawn.command, ["-p", "/usage", "--output-format", "json"], {
              cwd,
              env: spawn.env,
              extendEnv: false,
            }),
            { maxStdoutBytes: 65536 },
          );
          return res.code === 0 ? res.stdout : undefined;
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;

  // Log whitelisted `quota_renew` cold start so traffic monitor permits idle token refresh via a 40s disposable runtime.
  const renew = Effect.sync(() =>
    reportTrafficColdStart({
      provider: "antigravity",
      reason: "quota_renew",
      threadId: null,
      detail: "quota access_token refresh",
    }),
  ).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const s = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(s, exit));
        yield* i
          .withAuthProcess(Scope.close(s, Exit.void), i.startDisposableRuntime)
          .pipe(Effect.provideService(Scope.Scope, s));
      }).pipe(Effect.scoped, Effect.timeout("40 seconds"), Effect.ignore),
    ),
  );

  return Effect.gen(function* () {
    const direct = yield* readAntigravityQuota(
      credPath,
      renew,
      quotaVersion,
      readKeyringQuota,
    ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provide(FetchHttpClient.layer));
    if (direct.windows.length) {
      const cliEmail = yield* antigravityAccountEmail(credPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      return { ...direct, cliEmail };
    }
    return yield* i.fallbackProbe;
  });
}

export const deleteAntigravityNativeHistory =
  (driver: C.ProviderDriverKind, instanceId: C.ProviderInstanceId, profileDirectory: string) =>
  ({ cwd, nativeId }: { readonly cwd: string; readonly nativeId: string }) =>
    Effect.tryPromise({
      try: () => deleteAntigravityHistory(profileDirectory, cwd, nativeId),
      catch: (cause) =>
        new ProviderDriverError({
          driver,
          instanceId,
          detail: "Could not delete Antigravity session history.",
          cause,
        }),
    });
