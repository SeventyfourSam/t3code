// @effect-diagnostics nodeBuiltinImport:off -- DPAPI and the detached child use Node buffers, NTFS file links, and bootstrap fd 3.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import type * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import * as Electron from "electron";
import { connectDaemon } from "@t3tools/shared/custom/daemon-channel";

export const usesSharedDaemon = (environment: { isPackaged: boolean; platform: string }) =>
  environment.platform === "win32" && environment.isPackaged && Boolean(process.versions.electron);
export const daemonStartOnly = () => process.argv.includes("--daemon-start");

function hasCode(error: unknown, ...codes: string[]) {
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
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
  const temporary = file + "." + NodeCrypto.randomUUID();
  const secret = NodeCrypto.randomBytes(32).toString("hex");
  await NodeFSP.writeFile(temporary, Electron.safeStorage.encryptString(secret), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    await NodeFSP.link(temporary, file);
    return secret;
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    return await read();
  } finally {
    await NodeFSP.unlink(temporary);
  }
}

export async function existingDaemon(baseDir: string) {
  const secret = await daemonSecret(baseDir);
  try {
    return await connectDaemon(secret, "probe");
  } catch (error) {
    if (hasCode(error, "ENOENT", "ECONNREFUSED")) return undefined;
    throw error;
  }
}

export async function stopSharedDaemon(secret: string) {
  let pid: number;
  try {
    pid = (await connectDaemon(secret, "stop")).pid;
  } catch (error) {
    if (hasCode(error, "ENOENT", "ECONNREFUSED")) return;
    throw error;
  }
  const deadline = performance.now() + 30_000;
  do {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (hasCode(error, "ESRCH")) return;
      throw error;
    }
    await NodeTimersPromises.setTimeout(100);
  } while (performance.now() < deadline);
  throw new Error("The daemon did not finish shutting down.");
}

export async function attachOrStartDaemon(
  options: {
    executablePath: string;
    args: readonly string[];
    env: Record<string, string | undefined>;
    cwd: string;
    secret: string;
    bootstrap: string;
    home: string;
  },
  signal: AbortSignal,
) {
  try {
    return await connectDaemon(options.secret, "attach");
  } catch (error) {
    if (!hasCode(error, "ENOENT", "ECONNREFUSED")) throw error;
  }
  signal.throwIfAborted();
  const logs = NodePath.join(options.home, "userdata", "logs");
  await NodeFSP.mkdir(logs, { recursive: true });
  const log = await NodeFSP.open(NodePath.join(logs, "daemon.log"), "a", 0o600);
  let failure: Error | undefined;
  const child = await (async () => {
    try {
      if ((await log.stat()).size >= 4 * 1024 * 1024) await log.truncate(0);
      const daemon = NodeChildProcess.spawn(options.executablePath, options.args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env, T3CODE_CUSTOM_SHARED_DAEMON: "1" },
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log.fd, log.fd, "pipe"],
      });
      daemon.once("error", (error) => {
        failure = error;
      });
      return daemon;
    } finally {
      await log.close();
    }
  })();
  const bootstrap = child.stdio[3] as NodeStream.Writable;
  bootstrap.on("error", (error: Error) => {
    failure = error;
  });
  bootstrap.end(options.bootstrap + "\n");
  child.unref();
  const deadline = performance.now() + 180_000;
  while (!signal.aborted && performance.now() < deadline) {
    try {
      return await connectDaemon(options.secret, "attach");
    } catch (error) {
      if (!hasCode(error, "ENOENT", "ECONNREFUSED")) throw error;
    }
    if (failure) throw failure;
    if (child.exitCode !== null)
      throw new Error("Daemon exited during startup (" + child.exitCode + ").");
    await NodeTimersPromises.setTimeout(100, undefined, { signal });
  }
  throw new Error("Timed out connecting to the daemon.");
}
