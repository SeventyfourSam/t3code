// @effect-diagnostics-next-line nodeBuiltinImport:off -- OS socket inspection uses execFile with windowsHide and a short timeout.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export interface TcpRemoteEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface UpstreamConnectionFilter {
  readonly proxyPorts?: ReadonlySet<number>;
  readonly ignoredLoopbackPorts?: ReadonlySet<number>;
}

const PROBE_TIMEOUT_MS = 1_500;
const PROBE_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "::1" ||
    host.startsWith("127.") ||
    host.startsWith("::ffff:127.")
  );
}

function parseHostPort(endpoint: string): TcpRemoteEndpoint | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return null;
  let host: string;
  let portText: string;
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]:");
    if (closeBracket === -1) return null;
    host = trimmed.slice(1, closeBracket);
    portText = trimmed.slice(closeBracket + 2);
  } else {
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon === -1) return null;
    host = trimmed.slice(0, lastColon);
    portText = trimmed.slice(lastColon + 1);
  }
  const port = Number(portText);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: normalizeHost(host), port };
}

export function extractProxyPorts(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<number> {
  const ports = new Set<number>();
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    try {
      const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
      const host = normalizeHost(url.hostname);
      if (!isLoopbackHost(host)) continue;
      const port = Number(url.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        ports.add(port);
      }
    } catch {
      // Ignore malformed proxy values.
    }
  }
  return ports;
}

export function isUpstreamRemote(
  remote: TcpRemoteEndpoint,
  filter?: UpstreamConnectionFilter,
): boolean {
  const host = normalizeHost(remote.host);
  if (!host || host === "0.0.0.0" || host === "::" || host === "*") return false;
  if (!isLoopbackHost(host)) return true;
  if (filter?.ignoredLoopbackPorts?.has(remote.port)) return false;
  return filter?.proxyPorts?.has(remote.port) === true;
}

export function parseNetstatEstablishedRemotes(
  stdout: string,
  pid: number,
): ReadonlyArray<TcpRemoteEndpoint> {
  const targetPid = String(pid);
  const remotes: TcpRemoteEndpoint[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    if (parts[0]?.toUpperCase() !== "TCP") continue;
    if (parts[3]?.toUpperCase() !== "ESTABLISHED") continue;
    if (parts[4] !== targetPid) continue;
    const remote = parseHostPort(parts[2] ?? "");
    if (remote) remotes.push(remote);
  }
  return remotes;
}

export function parseLsofEstablishedRemotes(stdout: string): ReadonlyArray<TcpRemoteEndpoint> {
  const remotes: TcpRemoteEndpoint[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /->([^\s]+)\s+\(ESTABLISHED\)/.exec(line);
    if (!match?.[1]) continue;
    const remote = parseHostPort(match[1]);
    if (remote) remotes.push(remote);
  }
  return remotes;
}

function execText(command: string, args: ReadonlyArray<string>): Effect.Effect<string | null> {
  return Effect.callback<string | null>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      [...args],
      {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resume(Effect.succeed(null));
          return;
        }
        resume(Effect.succeed(stdout));
      },
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {
        // Ignore already-exited probe process.
      }
    });
  });
}

export function hasEstablishedUpstreamTcpConnection(
  input: {
    readonly pid: number;
    readonly platform?: NodeJS.Platform;
  } & UpstreamConnectionFilter,
): Effect.Effect<boolean> {
  if (!Number.isInteger(input.pid) || input.pid <= 0) {
    return Effect.succeed(false);
  }
  return Effect.gen(function* () {
    const platform = input.platform ?? (yield* HostProcess.Platform);
    if (platform === "win32") {
      const stdout = yield* execText("netstat", ["-ano", "-p", "TCP"]);
      return (
        stdout !== null &&
        parseNetstatEstablishedRemotes(stdout, input.pid).some((remote) =>
          isUpstreamRemote(remote, input),
        )
      );
    }
    const stdout = yield* execText("lsof", [
      "-Pan",
      "-p",
      String(input.pid),
      "-iTCP",
      "-sTCP:ESTABLISHED",
    ]);
    return (
      stdout !== null &&
      parseLsofEstablishedRemotes(stdout).some((remote) => isUpstreamRemote(remote, input))
    );
  });
}
