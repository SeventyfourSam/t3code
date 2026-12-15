// oxlint-disable effecttsgo/node-builtin-import -- DPAPI and the detached child use Node buffers, NTFS file links, and bootstrap fd 3.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import * as Electron from "electron";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  DesktopTelemetryControlMessage,
  type DesktopTelemetryControlMessage as TelemetryControlMessage,
} from "@t3tools/contracts";
import { connectDaemon } from "@t3tools/shared/custom/daemon-channel";
import * as ElectronApp from "../electron/ElectronApp.ts";

type EnvFlags = { readonly isPackaged: boolean; readonly platform: string };
type EnvBase = EnvFlags & { readonly baseDir: string };
type SpawnArgs = {
  readonly executablePath: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
};

const decodeTelemetryControl = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopTelemetryControlMessage),
);

export const usesSharedDaemon = (env: EnvFlags) =>
  env.platform === "win32" && env.isPackaged && Boolean(process.versions.electron);

export const daemonStartOnly = () => process.argv.includes("--daemon-start");

export const daemonChildEnv = (
  env: EnvFlags & {
    readonly resourcesPath: string;
    readonly path: { join: (...paths: string[]) => string };
  },
): Record<string, string> =>
  usesSharedDaemon(env)
    ? { T3CODE_DAEMON_TRAY: env.path.join(env.resourcesPath, "t3-daemon-tray.exe") }
    : {};

const hasCode = (error: unknown, ...codes: string[]) =>
  error instanceof Error && "code" in error && codes.includes(String(error.code));

async function tryConnect(secret: string, mode: "probe" | "stop" | "attach") {
  try {
    return await connectDaemon(secret, mode);
  } catch (error) {
    if (hasCode(error, "ENOENT", "ECONNREFUSED")) return undefined;
    throw error;
  }
}

export async function daemonSecret(baseDir: string) {
  const dir = NodePath.join(baseDir, "runtime");
  const file = NodePath.join(dir, "daemon-key.bin");
  const read = async () => Electron.safeStorage.decryptString(await NodeFSP.readFile(file));
  try {
    return await read();
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${NodeCrypto.randomUUID()}`;
  const secret = NodeCrypto.randomBytes(32).toString("hex");
  await NodeFSP.writeFile(temp, Electron.safeStorage.encryptString(secret), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    await NodeFSP.link(temp, file);
    return secret;
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    return await read();
  } finally {
    await NodeFSP.unlink(temp);
  }
}

export async function stopSharedDaemon(secret: string) {
  const stopped = await tryConnect(secret, "stop");
  if (!stopped) return;
  const deadline = performance.now() + 30_000;
  do {
    try {
      process.kill(stopped.pid, 0);
    } catch (error) {
      if (hasCode(error, "ESRCH")) return;
      throw error;
    }
    await NodeTimersPromises.setTimeout(100);
  } while (performance.now() < deadline);
  throw new Error("The daemon did not finish shutting down.");
}

export const probeSharedDaemon = (
  env: EnvBase,
  settings: { readonly wslOnly?: boolean; readonly wslBackendEnabled?: boolean },
) =>
  usesSharedDaemon(env) && !(settings.wslOnly && settings.wslBackendEnabled)
    ? Effect.promise(async () => tryConnect(await daemonSecret(env.baseDir), "probe"))
    : Effect.undefined;

export const stopSharedDaemonForEnvironment = (env: EnvBase) =>
  usesSharedDaemon(env)
    ? Effect.promise(async () => stopSharedDaemon(await daemonSecret(env.baseDir)))
    : Effect.void;

export const stopSharedDaemonForConfig = (
  config:
    | {
        readonly sharedDaemon?: boolean | undefined;
        readonly bootstrap: { readonly desktopBootstrapSecret?: string | undefined };
      }
    | undefined,
) =>
  config?.sharedDaemon && config.bootstrap.desktopBootstrapSecret
    ? Effect.promise(() => stopSharedDaemon(config.bootstrap.desktopBootstrapSecret!))
    : Effect.void;

export const finishDaemonStartOnly = (
  env: EnvFlags,
  backend: { readonly waitForReady: (timeout: Duration.Duration) => Effect.Effect<boolean> },
) =>
  usesSharedDaemon(env) && daemonStartOnly()
    ? backend
        .waitForReady(Duration.minutes(3))
        .pipe(
          Effect.andThen(ElectronApp.ElectronApp.pipe(Effect.flatMap((app) => app.quit))),
          Effect.as(true),
        )
    : Effect.succeed(false);

async function attachOrStartDaemon(
  options: SpawnArgs & {
    readonly secret: string;
    readonly bootstrap: string;
    readonly home: string;
  },
  signal: AbortSignal,
) {
  const attached = await tryConnect(options.secret, "attach");
  if (attached) return attached;
  signal.throwIfAborted();
  const logs = NodePath.join(options.home, "userdata", "logs");
  await NodeFSP.mkdir(logs, { recursive: true });
  const log = await NodeFSP.open(NodePath.join(logs, "daemon.log"), "a", 0o600);
  let failure: Error | undefined;
  let child: NodeChildProcess.ChildProcess;
  try {
    if ((await log.stat()).size >= 4 * 1024 * 1024) await log.truncate(0);
    child = NodeChildProcess.spawn(options.executablePath, options.args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env, T3CODE_CUSTOM_SHARED_DAEMON: "1" },
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log.fd, log.fd, "pipe"],
    });
    child.once("error", (error) => {
      failure = error;
    });
  } finally {
    await log.close();
  }
  const bootstrap = child.stdio[3] as NodeStream.Writable;
  bootstrap.on("error", (error: Error) => {
    failure = error;
  });
  bootstrap.end(options.bootstrap + "\n");
  child.unref();
  const deadline = performance.now() + 180_000;
  while (!signal.aborted && performance.now() < deadline) {
    const connected = await tryConnect(options.secret, "attach");
    if (connected) return connected;
    if (failure) throw failure;
    if (child.exitCode !== null)
      throw new Error(`Daemon exited during startup (${child.exitCode}).`);
    await NodeTimersPromises.setTimeout(100, undefined, { signal });
  }
  throw new Error("Timed out connecting to the daemon.");
}

export const runSharedDaemonProcess = Effect.fn("runSharedDaemonProcess")(function* <E1, E2>(
  options: SpawnArgs & {
    readonly bootstrap: {
      readonly desktopBootstrapSecret?: string | undefined;
      readonly t3Home?: string | undefined;
    };
    readonly desktopTelemetryStream: Stream.Stream<Uint8Array>;
    readonly desktopBrowserStream?: Stream.Stream<Uint8Array> | undefined;
    readonly onStarted?: ((pid: number) => Effect.Effect<void>) | undefined;
    readonly onDaemonStop?: (() => Effect.Effect<void>) | undefined;
    readonly onDesktopBrowserCommand?: ((line: string) => Effect.Effect<void>) | undefined;
    readonly onReady?: ((pid: number) => Effect.Effect<void>) | undefined;
    readonly onDesktopTelemetryControl?:
      | ((message: TelemetryControlMessage) => Effect.Effect<void>)
      | undefined;
    readonly onExitObserved?: (() => Effect.Effect<void>) | undefined;
  },
  bootstrapJson: string,
  errors: {
    readonly spawn: (cause: unknown) => E1;
    readonly exit: (pid: number, cause: unknown) => E2;
  },
) {
  const connection = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: (signal) =>
        attachOrStartDaemon(
          {
            ...options,
            secret: options.bootstrap.desktopBootstrapSecret!,
            home: options.bootstrap.t3Home!,
            bootstrap: bootstrapJson,
          },
          signal,
        ),
      catch: errors.spawn,
    }),
    ({ socket }) => Effect.sync(() => socket.destroy()),
  );
  const { socket, pid } = connection;
  yield* options.onStarted?.(pid) ?? Effect.void;
  const forward = (fd: number, stream: Stream.Stream<Uint8Array>) =>
    Stream.runForEach(stream, (chunk) =>
      Effect.sync(() => {
        if (!socket.destroyed) socket.write(`${fd} ${Buffer.from(chunk).toString("base64")}\n`);
      }),
    ).pipe(Effect.forkScoped);
  yield* forward(4, options.desktopTelemetryStream);
  if (options.desktopBrowserStream) yield* forward(6, options.desktopBrowserStream);
  socket.setTimeout(180_000, () => socket.destroy());
  yield* Stream.fromAsyncIterable({ [Symbol.asyncIterator]: () => connection.lines }, (cause) =>
    errors.exit(pid, cause),
  ).pipe(
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        if (line === "stop") {
          yield* options.onDaemonStop?.() ?? Effect.void;
          return;
        }
        const content = Buffer.from(line.slice(2), "base64").toString("utf8").trimEnd();
        if (line.startsWith("7 ")) {
          yield* options.onDesktopBrowserCommand?.(content) ?? Effect.void;
        } else if (line.startsWith("5 ")) {
          const decoded = yield* decodeTelemetryControl(content).pipe(Effect.option);
          if (Option.isNone(decoded)) return;
          if (decoded.value.type === "serverReady") {
            socket.setTimeout(0);
            yield* options.onReady?.(pid) ?? Effect.void;
          } else {
            yield* options.onDesktopTelemetryControl?.(decoded.value) ?? Effect.void;
          }
        }
      }),
    ),
  );
  yield* options.onExitObserved?.() ?? Effect.void;
  return { code: Option.none<number>(), reason: "Daemon disconnected." };
});
