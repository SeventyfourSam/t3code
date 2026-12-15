// oxlint-disable effecttsgo/node-builtin-import -- DPAPI and the detached child use Node buffers, NTFS file links, and bootstrap fd 3.

/**
 * Packaged Windows shared-daemon lifecycle for Electron, decoupling server lifetime from window
 * close. Hooked into `DesktopApp.ts`, `DesktopLifecycle.ts`, `DesktopBackendConfiguration.ts`,
 * `DesktopBackendManager.ts`, and `DesktopBackendPool.ts`; pairs with `shared/custom/daemonChannel.ts`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as Electron from "electron";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { DesktopTelemetryControlMessage } from "@t3tools/contracts";
import { connectDaemon } from "@t3tools/shared/custom/daemon-channel";
import * as ElectronApp from "../electron/ElectronApp.ts";

type Opt<T> = T | undefined;
type Fx = Effect.Effect<void>;
type EnvFlags = { isPackaged: boolean; platform: string };
type EnvBase = EnvFlags & { baseDir: string };
type DaemonOpts = {
  executablePath: string;
  args: ReadonlyArray<string>;
  env: Record<string, Opt<string>>;
  cwd: string;
  bootstrap: { desktopBootstrapSecret?: Opt<string>; t3Home?: Opt<string> };
  desktopTelemetryStream: Stream.Stream<Uint8Array>;
  desktopBrowserStream?: Opt<Stream.Stream<Uint8Array>>;
  onStarted?: Opt<(pid: number) => Fx>;
  onDaemonStop?: Opt<() => Fx>;
  onDesktopBrowserCommand?: Opt<(line: string) => Fx>;
  onReady?: Opt<(pid: number) => Fx>;
  onDesktopTelemetryControl?: Opt<(m: DesktopTelemetryControlMessage) => Fx>;
  onExitObserved?: Opt<() => Fx>;
};

const decodeControl = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopTelemetryControlMessage),
);
const catchCode = (e: unknown, ...codes: string[]) => {
  if (e instanceof Error && "code" in e && codes.includes(String(e.code))) return undefined;
  throw e;
};
const tryConnect = (secret: string, mode: "probe" | "stop" | "attach") =>
  connectDaemon(secret, mode).catch((e: unknown) => catchCode(e, "ENOENT", "ECONNREFUSED"));

export const usesSharedDaemon = (env: EnvFlags) =>
  env.platform === "win32" && env.isPackaged && Boolean(process.versions.electron);
export const daemonStartOnly = () => process.argv.includes("--daemon-start");
export const daemonChildEnv = (
  env: EnvFlags & { resourcesPath: string; path: { join: (...p: string[]) => string } },
): Record<string, string> =>
  usesSharedDaemon(env)
    ? { T3CODE_DAEMON_TRAY: env.path.join(env.resourcesPath, "t3-daemon-tray.exe") }
    : {};

// Persists a 32-byte hex pipe secret encrypted via Electron safeStorage (Windows DPAPI).
// Writes to a unique temp file with `wx` then atomically hard-links to `daemon-key.bin`, reading
// the winner on `EEXIST` so concurrent Electron launches converge on one shared secret.
export async function daemonSecret(baseDir: string) {
  const dir = NodePath.join(baseDir, "runtime");
  const file = NodePath.join(dir, "daemon-key.bin");
  const read = async () => Electron.safeStorage.decryptString(await NodeFSP.readFile(file));
  const existing = await read().catch((e: unknown) => catchCode(e, "ENOENT"));
  if (existing !== undefined) return existing;
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${NodeCrypto.randomUUID()}`;
  const secret = NodeCrypto.randomBytes(32).toString("hex");
  await NodeFSP.writeFile(temp, Electron.safeStorage.encryptString(secret), {
    flag: "wx",
    mode: 0o600,
  });
  return NodeFSP.link(temp, file)
    .then(
      () => secret,
      (e: unknown) => (catchCode(e, "EEXIST"), read()),
    )
    .finally(() => NodeFSP.unlink(temp));
}

async function stopSharedDaemon(secret: string) {
  const stopped = await tryConnect(secret, "stop");
  if (!stopped) return;
  for (const end = performance.now() + 30_000; performance.now() < end;) {
    try {
      process.kill(stopped.pid, 0);
    } catch (e) {
      catchCode(e, "ESRCH");
      return;
    }
    await NodeTimersPromises.setTimeout(100);
  }
  throw new Error("The daemon did not finish shutting down.");
}

export const probeSharedDaemon = (
  env: EnvBase,
  s: { wslOnly?: boolean; wslBackendEnabled?: boolean },
) =>
  usesSharedDaemon(env) && !(s.wslOnly && s.wslBackendEnabled)
    ? Effect.promise(async () => tryConnect(await daemonSecret(env.baseDir), "probe"))
    : Effect.undefined;

export const stopSharedDaemonForEnvironment = (env: EnvBase) =>
  usesSharedDaemon(env)
    ? Effect.promise(async () => stopSharedDaemon(await daemonSecret(env.baseDir)))
    : Effect.void;

export const stopSharedDaemonForConfig = (config?: {
  sharedDaemon?: Opt<boolean>;
  bootstrap: { desktopBootstrapSecret?: Opt<string> };
}) =>
  config?.sharedDaemon && config.bootstrap.desktopBootstrapSecret
    ? Effect.promise(() => stopSharedDaemon(config.bootstrap.desktopBootstrapSecret!))
    : Effect.void;

export const finishDaemonStartOnly = (
  env: EnvFlags,
  backend: { waitForReady: (t: Duration.Duration) => Effect.Effect<boolean> },
) =>
  usesSharedDaemon(env) && daemonStartOnly()
    ? backend
        .waitForReady(Duration.minutes(3))
        .pipe(
          Effect.andThen(ElectronApp.ElectronApp.pipe(Effect.flatMap((a) => a.quit))),
          Effect.as(true),
        )
    : Effect.succeed(false);

// Passes bootstrap JSON once over inherited pipe fd 3 before `unref()` so secrets stay out of
// command-line args/env, caps `daemon.log` at 4 MiB, and polls named-pipe attach up to 180s.
async function attachOrStart(opts: DaemonOpts, bootstrapJson: string, signal: AbortSignal) {
  const secret = opts.bootstrap.desktopBootstrapSecret!;
  const attached = await tryConnect(secret, "attach");
  if (attached) return attached;
  signal.throwIfAborted();
  const logs = NodePath.join(opts.bootstrap.t3Home!, "userdata", "logs");
  await NodeFSP.mkdir(logs, { recursive: true });
  const log = await NodeFSP.open(NodePath.join(logs, "daemon.log"), "a", 0o600);
  let failure: Error | undefined;
  const onError = (e: Error) => void (failure = e);
  let child: NodeChildProcess.ChildProcess;
  try {
    if ((await log.stat()).size >= 4 * 1024 * 1024) await log.truncate(0);
    child = NodeChildProcess.spawn(opts.executablePath, opts.args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, T3CODE_CUSTOM_SHARED_DAEMON: "1" },
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log.fd, log.fd, "pipe"],
    }).once("error", onError);
  } finally {
    await log.close();
  }
  (child.stdio[3] as NodeJS.WritableStream).on("error", onError).end(`${bootstrapJson}\n`);
  child.unref();
  for (const end = performance.now() + 180_000; !signal.aborted && performance.now() < end;) {
    const connected = await tryConnect(secret, "attach");
    if (connected) return connected;
    if (failure) throw failure;
    if (child.exitCode !== null)
      throw new Error(`Daemon exited during startup (${child.exitCode}).`);
    await NodeTimersPromises.setTimeout(100, undefined, { signal });
  }
  throw new Error("Timed out connecting to the daemon.");
}

// Bridges Electron streams onto `<fd> <base64>\n` frames (out: fd 4 telemetry, fd 6 browser;
// in: fd 5 telemetry/serverReady control, fd 7 browser commands) and clears the 180s startup socket
// timeout once `serverReady` arrives.
export const runSharedDaemonProcess = Effect.fn("runSharedDaemonProcess")(function* <E1, E2>(
  opts: DaemonOpts,
  bootstrapJson: string,
  errors: { spawn: (cause: unknown) => E1; exit: (pid: number, cause: unknown) => E2 },
) {
  const run = (fx?: Fx) => fx ?? Effect.void;
  const { socket, pid, lines } = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: (signal) => attachOrStart(opts, bootstrapJson, signal),
      catch: errors.spawn,
    }),
    ({ socket }) => Effect.sync(() => socket.destroy()),
  );
  yield* run(opts.onStarted?.(pid));
  const forward = (fd: number, stream: Stream.Stream<Uint8Array>) =>
    Stream.runForEach(stream, (chunk) =>
      Effect.sync(() => {
        if (!socket.destroyed) socket.write(`${fd} ${Buffer.from(chunk).toString("base64")}\n`);
      }),
    ).pipe(Effect.forkScoped);
  yield* forward(4, opts.desktopTelemetryStream);
  if (opts.desktopBrowserStream) yield* forward(6, opts.desktopBrowserStream);
  socket.setTimeout(180_000, () => socket.destroy());
  yield* Stream.fromAsyncIterable({ [Symbol.asyncIterator]: () => lines }, (e) =>
    errors.exit(pid, e),
  ).pipe(
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        if (line === "stop") return yield* run(opts.onDaemonStop?.());
        const content = Buffer.from(line.slice(2), "base64").toString("utf8").trimEnd();
        if (line.startsWith("7 ")) return yield* run(opts.onDesktopBrowserCommand?.(content));
        if (!line.startsWith("5 ")) return;
        const decoded = yield* decodeControl(content).pipe(Effect.option);
        if (Option.isNone(decoded)) return;
        if (decoded.value.type === "serverReady") {
          socket.setTimeout(0);
          return yield* run(opts.onReady?.(pid));
        }
        yield* run(opts.onDesktopTelemetryControl?.(decoded.value));
      }),
    ),
  );
  yield* run(opts.onExitObserved?.());
  return { code: Option.none<number>(), reason: "Daemon disconnected." };
});
