// oxlint-disable effecttsgo/node-builtin-import -- Mihomo Windows named pipe / Unix socket polling uses node:http socketPath and node:path basename.

/**
 * Mihomo `/connections` poller (HTTP URL or Windows named pipe / Unix socket) and per-connection byte delta tracker.
 * Polled by `TrafficMonitorService.ts`; emits `TrafficDeltaEntry` rows consumed by `TrafficStore.ts`.
 * Drops traffic that is neither on a configured metered proxy chain nor owned by a T3/agent process.
 */
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import type { TrafficDeltaEntry } from "./TrafficStore.ts";

export interface MihomoConnectionsResponse {
  readonly uploadTotal?: number;
  readonly downloadTotal?: number;
  readonly connections?: ReadonlyArray<{
    readonly id: string;
    readonly upload: number;
    readonly download: number;
    readonly chains?: ReadonlyArray<string>;
    readonly metadata?: {
      readonly process?: string;
      readonly processPath?: string;
      readonly host?: string;
      readonly destinationIP?: string;
    };
  }>;
}

export interface MihomoEndpointConfig {
  readonly socketPath: string;
  readonly url: string;
  readonly secret: string;
  readonly meteredProxies: ReadonlyArray<string>;
}

const T3_PROCS = new Set(
  "agy.exe|agy|claude.exe|claude|codex.exe|codex|opencode.exe|opencode|t3 code (beta).exe|t3 code.exe|t3-code.exe|t3-code|t3.exe".split(
    "|",
  ),
);

// Force win32 basename after normalizing slashes so Windows and POSIX paths resolve to identical executable names.
export const normalizeProcessName = (rawProcess?: string, rawPath?: string) => {
  const c = rawProcess?.trim() || rawPath?.trim() || "";
  return c ? NodePath.win32.basename(c.replace(/\//gu, "\\")).trim() || "unknown" : "unknown";
};
export const isT3RelatedProcess = (name: string) => {
  const lower = name.toLowerCase();
  return T3_PROCS.has(lower) || lower.startsWith("t3 code");
};
export const describeMihomoEndpoint = (c: MihomoEndpointConfig) =>
  c.url.trim() || c.socketPath.trim() || "unconfigured";

export async function fetchMihomoConnections(
  config: MihomoEndpointConfig,
  timeoutMs = 3_000,
): Promise<MihomoConnectionsResponse> {
  const [urlStr, socketPath, secret] = [
    config.url.trim(),
    config.socketPath.trim(),
    config.secret.trim(),
  ];
  if (!urlStr && !socketPath) throw new Error("Mihomo endpoint is not configured");
  const headers: Record<string, string> = secret ? { Authorization: `Bearer ${secret}` } : {};
  const u = urlStr ? new URL(urlStr) : null;
  const opts: NodeHttp.RequestOptions = u
    ? {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: `${u.pathname.replace(/\/+$/u, "")}/connections`,
        method: "GET",
        headers,
      }
    : { socketPath, path: "/connections", method: "GET", headers };

  return await new Promise((resolve, reject) => {
    const req = NodeHttp.request(opts, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        res.resume();
        return reject(new Error(`Mihomo HTTP ${String(res.statusCode ?? "unknown")}`));
      }
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (parsed === null || typeof parsed !== "object")
            return reject(new Error("Invalid Mihomo JSON payload"));
          resolve(parsed as MihomoConnectionsResponse);
        } catch (err) {
          reject(err);
        }
      });
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error(`Mihomo request timed out after ${timeoutMs}ms`)),
    );
    req.on("error", reject);
    req.end();
  });
}

export class MihomoDeltaTracker {
  private readonly tracked = new Map<string, readonly [upload: number, download: number]>();
  private initialized = false;

  ingest(
    response: MihomoConnectionsResponse,
    options: {
      readonly nowMs: number;
      readonly isIdle: boolean;
      readonly meteredProxies: ReadonlyArray<string>;
    },
  ) {
    const connections = response.connections ?? [];
    const meteredSet = new Set(options.meteredProxies.map((e) => e.toLowerCase()));
    const minuteMs = Math.floor(options.nowMs / 60_000) * 60_000;
    const seen = new Set<string>();
    const deltas: TrafficDeltaEntry[] = [];

    for (const c of connections) {
      if (!c || typeof c.id !== "string" || !c.id) continue;
      seen.add(c.id);
      const upload = typeof c.upload === "number" && Number.isFinite(c.upload) ? c.upload : 0;
      const download =
        typeof c.download === "number" && Number.isFinite(c.download) ? c.download : 0;
      const prev = this.tracked.get(c.id);
      this.tracked.set(c.id, [upload, download]);
      // Seed baselines on the first poll without emitting deltas so pre-existing socket totals are not counted as a startup spike.
      if (!this.initialized) continue;
      const uploadBytes = Math.max(0, prev ? upload - prev[0] : upload);
      const downloadBytes = Math.max(0, prev ? download - prev[1] : download);
      const newConns = prev ? 0 : 1;
      if (!uploadBytes && !downloadBytes && !newConns) continue;
      const process = normalizeProcessName(c.metadata?.process, c.metadata?.processPath);
      const isT3 = isT3RelatedProcess(process);
      const metered = c.chains?.find((ch) => meteredSet.has(ch.toLowerCase()));
      const isMetered = metered !== undefined;
      if (!isMetered && !isT3) continue;
      deltas.push({
        minuteMs,
        process,
        host: c.metadata?.host?.trim() || c.metadata?.destinationIP?.trim() || "unknown",
        proxy: metered ?? c.chains?.at(-1) ?? c.chains?.[0] ?? "DIRECT",
        isT3,
        isMetered,
        isIdle: options.isIdle,
        uploadBytes,
        downloadBytes,
        connections: newConns,
      });
    }
    for (const id of this.tracked.keys()) if (!seen.has(id)) this.tracked.delete(id);
    this.initialized = true;
    return { activeConnections: connections.length, deltas };
  }
}
