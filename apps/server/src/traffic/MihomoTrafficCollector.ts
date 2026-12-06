// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mihomo Windows named pipe / Unix socket polling uses node:http socketPath.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Process name normalization uses basename.
import * as NodePath from "node:path";

import type { TrafficDeltaEntry } from "./TrafficStore.ts";

export interface MihomoConnectionItem {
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
}

export interface MihomoConnectionsResponse {
  readonly uploadTotal?: number;
  readonly downloadTotal?: number;
  readonly connections?: ReadonlyArray<MihomoConnectionItem>;
}

export interface MihomoEndpointConfig {
  readonly socketPath: string;
  readonly url: string;
  readonly secret: string;
  readonly meteredProxies: ReadonlyArray<string>;
}

export type MihomoFetcher = (config: MihomoEndpointConfig) => Promise<MihomoConnectionsResponse>;

const T3_PROCESS_NAMES = new Set([
  "agy.exe",
  "agy",
  "claude.exe",
  "claude",
  "codex.exe",
  "codex",
  "opencode.exe",
  "opencode",
  "t3 code (beta).exe",
  "t3 code.exe",
  "t3-code.exe",
  "t3-code",
  "t3.exe",
]);

export function normalizeProcessName(rawProcess?: string, rawPath?: string): string {
  const candidate = (rawProcess && rawProcess.trim()) || (rawPath && rawPath.trim()) || "";
  if (!candidate) return "unknown";
  const base = NodePath.win32.basename(candidate.replace(/\//gu, "\\")).trim();
  return base || "unknown";
}

export function isT3RelatedProcess(processName: string): boolean {
  const lower = processName.toLowerCase();
  if (T3_PROCESS_NAMES.has(lower)) return true;
  if (lower.startsWith("t3 code")) return true;
  return false;
}

function resolveProxyLabel(
  chains: ReadonlyArray<string> | undefined,
  meteredSet: ReadonlySet<string>,
): { readonly proxy: string; readonly isMetered: boolean } {
  if (!chains || chains.length === 0) {
    return { proxy: "DIRECT", isMetered: false };
  }
  for (const chain of chains) {
    if (meteredSet.has(chain.toLowerCase())) {
      return { proxy: chain, isMetered: true };
    }
  }
  const leaf = chains[chains.length - 1] ?? chains[0] ?? "DIRECT";
  return { proxy: leaf, isMetered: false };
}

export function describeMihomoEndpoint(config: MihomoEndpointConfig): string {
  if (config.url.trim().length > 0) return config.url.trim();
  if (config.socketPath.trim().length > 0) return config.socketPath.trim();
  return "unconfigured";
}

export async function fetchMihomoConnections(
  config: MihomoEndpointConfig,
  timeoutMs = 3_000,
): Promise<MihomoConnectionsResponse> {
  const urlStr = config.url.trim();
  const socketPath = config.socketPath.trim();
  if (!urlStr && !socketPath) {
    throw new Error("Mihomo endpoint is not configured");
  }

  const headers: Record<string, string> = {};
  if (config.secret.trim().length > 0) {
    headers.Authorization = `Bearer ${config.secret.trim()}`;
  }

  return await new Promise<MihomoConnectionsResponse>((resolve, reject) => {
    let requestOptions: NodeHttp.RequestOptions;
    if (urlStr) {
      const parsed = new URL(urlStr);
      const basePath = parsed.pathname.replace(/\/+$/u, "");
      requestOptions = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${basePath}/connections`,
        method: "GET",
        headers,
      };
    } else {
      requestOptions = {
        socketPath,
        path: "/connections",
        method: "GET",
        headers,
      };
    }

    const req = NodeHttp.request(requestOptions, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        res.resume();
        reject(new Error(`Mihomo HTTP ${String(res.statusCode ?? "unknown")}`));
        return;
      }
      const chunks: Array<Buffer> = [];
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          const parsed: unknown = JSON.parse(text);
          if (parsed === null || typeof parsed !== "object") {
            reject(new Error("Invalid Mihomo JSON payload"));
            return;
          }
          resolve(parsed as MihomoConnectionsResponse);
        } catch (error) {
          reject(error);
        }
      });
      res.on("error", reject);
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Mihomo request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

interface TrackedConnection {
  readonly upload: number;
  readonly download: number;
}

export interface MihomoPollResult {
  readonly activeConnections: number;
  readonly deltas: ReadonlyArray<TrafficDeltaEntry>;
}

/**
 * Computes exact per-connection byte deltas across consecutive Mihomo `/connections` snapshots.
 * The first poll seeds active connection counters without emitting historical totals.
 */
export class MihomoDeltaTracker {
  private readonly tracked = new Map<string, TrackedConnection>();
  private initialized = false;

  ingest(
    response: MihomoConnectionsResponse,
    options: {
      readonly nowMs: number;
      readonly isIdle: boolean;
      readonly meteredProxies: ReadonlyArray<string>;
    },
  ): MihomoPollResult {
    const connections = response.connections ?? [];
    const meteredSet = new Set(options.meteredProxies.map((entry) => entry.toLowerCase()));
    const minuteMs = Math.floor(options.nowMs / 60_000) * 60_000;
    const seenIds = new Set<string>();
    const deltas: Array<TrafficDeltaEntry> = [];

    for (const conn of connections) {
      if (!conn || typeof conn.id !== "string" || conn.id.length === 0) continue;
      seenIds.add(conn.id);
      const upload =
        typeof conn.upload === "number" && Number.isFinite(conn.upload) ? conn.upload : 0;
      const download =
        typeof conn.download === "number" && Number.isFinite(conn.download) ? conn.download : 0;
      const prev = this.tracked.get(conn.id);
      this.tracked.set(conn.id, { upload, download });

      if (!this.initialized) {
        continue;
      }

      const deltaUpload = prev ? Math.max(0, upload - prev.upload) : Math.max(0, upload);
      const deltaDownload = prev ? Math.max(0, download - prev.download) : Math.max(0, download);
      const newConnections = prev ? 0 : 1;

      if (deltaUpload === 0 && deltaDownload === 0 && newConnections === 0) {
        continue;
      }

      const processName = normalizeProcessName(conn.metadata?.process, conn.metadata?.processPath);
      const isT3 = isT3RelatedProcess(processName);
      const { proxy, isMetered } = resolveProxyLabel(conn.chains, meteredSet);

      // Record all processes on metered proxies, plus T3-related processes on any proxy.
      if (!isMetered && !isT3) {
        continue;
      }

      const host =
        (conn.metadata?.host && conn.metadata.host.trim()) ||
        (conn.metadata?.destinationIP && conn.metadata.destinationIP.trim()) ||
        "unknown";

      deltas.push({
        minuteMs,
        process: processName,
        host,
        proxy,
        isT3,
        isMetered,
        isIdle: options.isIdle,
        uploadBytes: deltaUpload,
        downloadBytes: deltaDownload,
        connections: newConnections,
      });
    }

    for (const existingId of this.tracked.keys()) {
      if (!seenIds.has(existingId)) {
        this.tracked.delete(existingId);
      }
    }

    this.initialized = true;
    return {
      activeConnections: connections.length,
      deltas,
    };
  }
}
