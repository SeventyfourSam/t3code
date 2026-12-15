// oxlint-disable effecttsgo/node-builtin-import -- Mihomo Windows named pipe / Unix socket polling uses node:http socketPath and node:path basename.
import * as NodeHttp from "node:http";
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
  const candidate = rawProcess?.trim() || rawPath?.trim() || "";
  if (!candidate) return "unknown";
  return NodePath.win32.basename(candidate.replace(/\//gu, "\\")).trim() || "unknown";
}

export function isT3RelatedProcess(processName: string): boolean {
  const lower = processName.toLowerCase();
  return T3_PROCESS_NAMES.has(lower) || lower.startsWith("t3 code");
}

function resolveProxyLabel(
  chains: ReadonlyArray<string> | undefined,
  meteredSet: ReadonlySet<string>,
): { readonly proxy: string; readonly isMetered: boolean } {
  if (!chains?.length) return { proxy: "DIRECT", isMetered: false };
  const metered = chains.find((chain) => meteredSet.has(chain.toLowerCase()));
  if (metered) return { proxy: metered, isMetered: true };
  return { proxy: chains.at(-1) ?? chains[0] ?? "DIRECT", isMetered: false };
}

export const describeMihomoEndpoint = (config: MihomoEndpointConfig): string =>
  config.url.trim() || config.socketPath.trim() || "unconfigured";

export async function fetchMihomoConnections(
  config: MihomoEndpointConfig,
  timeoutMs = 3_000,
): Promise<MihomoConnectionsResponse> {
  const urlStr = config.url.trim();
  const socketPath = config.socketPath.trim();
  if (!urlStr && !socketPath) throw new Error("Mihomo endpoint is not configured");

  const headers: Record<string, string> = {};
  if (config.secret.trim()) headers.Authorization = `Bearer ${config.secret.trim()}`;

  return await new Promise<MihomoConnectionsResponse>((resolve, reject) => {
    const requestOptions: NodeHttp.RequestOptions = urlStr
      ? (() => {
          const parsed = new URL(urlStr);
          return {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || undefined,
            path: `${parsed.pathname.replace(/\/+$/u, "")}/connections`,
            method: "GET",
            headers,
          };
        })()
      : { socketPath, path: "/connections", method: "GET", headers };

    const req = NodeHttp.request(requestOptions, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        res.resume();
        return reject(new Error(`Mihomo HTTP ${String(res.statusCode ?? "unknown")}`));
      }
      const chunks: Array<Buffer> = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (parsed === null || typeof parsed !== "object") {
            return reject(new Error("Invalid Mihomo JSON payload"));
          }
          resolve(parsed as MihomoConnectionsResponse);
        } catch (error) {
          reject(error);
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

export interface MihomoPollResult {
  readonly activeConnections: number;
  readonly deltas: ReadonlyArray<TrafficDeltaEntry>;
}

export class MihomoDeltaTracker {
  private readonly tracked = new Map<
    string,
    { readonly upload: number; readonly download: number }
  >();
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
    const meteredSet = new Set(options.meteredProxies.map((e) => e.toLowerCase()));
    const minuteMs = Math.floor(options.nowMs / 60_000) * 60_000;
    const seenIds = new Set<string>();
    const deltas: Array<TrafficDeltaEntry> = [];

    for (const conn of connections) {
      if (!conn || typeof conn.id !== "string" || !conn.id) continue;
      seenIds.add(conn.id);
      const upload =
        typeof conn.upload === "number" && Number.isFinite(conn.upload) ? conn.upload : 0;
      const download =
        typeof conn.download === "number" && Number.isFinite(conn.download) ? conn.download : 0;
      const prev = this.tracked.get(conn.id);
      this.tracked.set(conn.id, { upload, download });
      if (!this.initialized) continue;

      const deltaUpload = prev ? Math.max(0, upload - prev.upload) : Math.max(0, upload);
      const deltaDownload = prev ? Math.max(0, download - prev.download) : Math.max(0, download);
      const newConnections = prev ? 0 : 1;
      if (deltaUpload === 0 && deltaDownload === 0 && newConnections === 0) continue;

      const processName = normalizeProcessName(conn.metadata?.process, conn.metadata?.processPath);
      const isT3 = isT3RelatedProcess(processName);
      const { proxy, isMetered } = resolveProxyLabel(conn.chains, meteredSet);
      if (!isMetered && !isT3) continue;

      deltas.push({
        minuteMs,
        process: processName,
        host: conn.metadata?.host?.trim() || conn.metadata?.destinationIP?.trim() || "unknown",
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
      if (!seenIds.has(existingId)) this.tracked.delete(existingId);
    }
    this.initialized = true;
    return { activeConnections: connections.length, deltas };
  }
}
