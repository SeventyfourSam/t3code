// oxlint-disable-next-line effecttsgo/node-builtin-import -- OS socket inspection uses execFile with windowsHide and a short timeout.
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

const normalizeHost = (raw: string): string => {
  const t = raw.trim().toLowerCase();
  return t.startsWith("[") && t.endsWith("]") ? t.slice(1, -1) : t;
};

const isLoopbackHost = (host: string): boolean =>
  host === "localhost" ||
  host === "::1" ||
  host.startsWith("127.") ||
  host.startsWith("::ffff:127.");

function parseHostPort(endpoint: string): TcpRemoteEndpoint | null {
  const t = endpoint.trim();
  const sep = t.startsWith("[") ? t.indexOf("]:") : t.lastIndexOf(":");
  if (sep <= 0) return null;
  const host = t.startsWith("[") ? t.slice(1, sep) : t.slice(0, sep);
  const port = Number(t.slice(sep + (t.startsWith("[") ? 2 : 1)));
  return host && Number.isInteger(port) && port > 0 && port <= 65535
    ? { host: normalizeHost(host), port }
    : null;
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
      const port = Number(url.port);
      if (
        isLoopbackHost(normalizeHost(url.hostname)) &&
        Number.isInteger(port) &&
        port > 0 &&
        port <= 65535
      ) {
        ports.add(port);
      }
    } catch {}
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
  return (
    !filter?.ignoredLoopbackPorts?.has(remote.port) && filter?.proxyPorts?.has(remote.port) === true
  );
}

export function parseNetstatEstablishedRemotes(
  stdout: string,
  pid: number,
): ReadonlyArray<TcpRemoteEndpoint> {
  const targetPid = String(pid);
  const remotes: TcpRemoteEndpoint[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (
      parts.length >= 5 &&
      parts[0]?.toUpperCase() === "TCP" &&
      parts[3]?.toUpperCase() === "ESTABLISHED" &&
      parts[4] === targetPid
    ) {
      const remote = parseHostPort(parts[2] ?? "");
      if (remote) remotes.push(remote);
    }
  }
  return remotes;
}

export function parseLsofEstablishedRemotes(stdout: string): ReadonlyArray<TcpRemoteEndpoint> {
  const remotes: TcpRemoteEndpoint[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /->([^\s]+)\s+\(ESTABLISHED\)/.exec(line);
    const remote = match?.[1] ? parseHostPort(match[1]) : null;
    if (remote) remotes.push(remote);
  }
  return remotes;
}

const execText = (command: string, args: ReadonlyArray<string>): Effect.Effect<string | null> =>
  Effect.callback<string | null>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      [...args],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BUFFER_BYTES, windowsHide: true },
      (error, stdout) => resume(Effect.succeed(error ? null : stdout)),
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {}
    });
  });

export function hasEstablishedUpstreamTcpConnection(
  input: { readonly pid: number; readonly platform?: NodeJS.Platform } & UpstreamConnectionFilter,
): Effect.Effect<boolean> {
  if (!Number.isInteger(input.pid) || input.pid <= 0) return Effect.succeed(false);
  return Effect.gen(function* () {
    const platform = input.platform ?? (yield* HostProcess.Platform);
    const stdout =
      platform === "win32"
        ? yield* execText("netstat", ["-ano", "-p", "TCP"])
        : yield* execText("lsof", ["-Pan", "-p", String(input.pid), "-iTCP", "-sTCP:ESTABLISHED"]);
    if (stdout === null) return false;
    const remotes =
      platform === "win32"
        ? parseNetstatEstablishedRemotes(stdout, input.pid)
        : parseLsofEstablishedRemotes(stdout);
    return remotes.some((remote) => isUpstreamRemote(remote, input));
  });
}
