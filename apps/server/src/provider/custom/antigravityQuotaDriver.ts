import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { ProviderDriverError } from "../Errors.ts";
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
import { deleteAntigravityHistory } from "../acp/custom/antigravityAcpCustom.ts";
import { antigravityAccountEmail, readAntigravityQuota } from "../antigravityQuota.ts";

export type AntigravityQuotaProbeResult = ServerProviderUsageLimits & {
  readonly cliEmail?: string | undefined;
};

export function makeCustomAntigravityQuotaProbe<E1, E2, E3, E4>(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly platform: NodeJS.Platform;
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly binaryPath: string;
  readonly processEnvironment: NodeJS.ProcessEnv;
  readonly resolveBinary: (
    binaryPath: string,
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
    effect: Effect.Effect<void, E3, Scope.Scope>,
  ) => Effect.Effect<void, E4, Scope.Scope>;
  readonly fallbackProbe: Effect.Effect<AntigravityQuotaProbeResult>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}): Effect.Effect<AntigravityQuotaProbeResult> {
  const { fileSystem, path, spawner, processEnvironment } = input;
  let lastQuotaBinary: { path: string; modified: number; version: string } | undefined;

  const quotaVersion = Effect.gen(function* () {
    const executable = yield* input.resolveBinary(input.binaryPath, processEnvironment);
    if (executable.version) return executable.version;
    const binary = executable.executablePath;
    const info = yield* fileSystem.stat(binary);
    const modified = Option.getOrUndefined(info.mtime)?.getTime();
    if (lastQuotaBinary?.path === binary && lastQuotaBinary.modified === modified) {
      return lastQuotaBinary.version;
    }
    const command = yield* resolveSpawnCommand(binary, ["--version"], {
      env: processEnvironment,
    });
    const result = yield* spawnAndCollect(
      binary,
      ChildProcess.make(command.command, command.args, {
        shell: command.shell,
        env: processEnvironment,
        extendEnv: false,
      }),
      { maxStdoutBytes: 4096 },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeout("10 seconds"),
    );
    const version = parseCliVersionResult(result);
    if (version && modified !== undefined) {
      lastQuotaBinary = { path: binary, modified, version };
    }
    return version;
  }).pipe(Effect.orElseSucceed(() => null));

  const quotaCredentialPath = path.join(
    input.profileDirectory,
    "antigravity-acp",
    "antigravity-oauth-token",
  );

  // ACP and print mode share the macOS keychain, but use separate file logins.
  // A named instance must never borrow the default account's limits.
  const readKeyringQuota =
    input.platform === "darwin" && input.instanceId === defaultInstanceIdForDriver(input.driver)
      ? Effect.gen(function* () {
          const cliLogin = path.join(
            input.userHome,
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          if (yield* fileSystem.exists(cliLogin)) return undefined;
          const cwd = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-antigravity-quota-",
          });
          const { spawn } = yield* input.prepareSpawn(cwd, processEnvironment);
          const result = yield* spawnAndCollect(
            spawn.command,
            ChildProcess.make(spawn.command, ["-p", "/usage", "--output-format", "json"], {
              cwd,
              env: spawn.env,
              extendEnv: false,
            }),
            { maxStdoutBytes: 65536 },
          );
          return result.code === 0 ? result.stdout : undefined;
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;

  const renewSession = Effect.gen(function* () {
    const processScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
    yield* input
      .withAuthProcess(Scope.close(processScope, Exit.void), input.startDisposableRuntime)
      .pipe(Effect.provideService(Scope.Scope, processScope));
  }).pipe(Effect.scoped, Effect.timeout("40 seconds"), Effect.ignore);

  const renew = Effect.sync(() => {
    reportTrafficColdStart({
      provider: "antigravity",
      reason: "quota_renew",
      threadId: null,
      detail: "quota access_token refresh",
    });
  }).pipe(Effect.andThen(renewSession));

  return Effect.gen(function* () {
    const direct = yield* readAntigravityQuota(
      quotaCredentialPath,
      renew,
      quotaVersion,
      readKeyringQuota,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provide(FetchHttpClient.layer),
    );
    if (direct.windows.length > 0) {
      const cliEmail = yield* antigravityAccountEmail(quotaCredentialPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      return { ...direct, cliEmail };
    }
    return yield* input.fallbackProbe;
  });
}

export const deleteAntigravityNativeHistory =
  (driver: ProviderDriverKind, instanceId: ProviderInstanceId, profileDirectory: string) =>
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
