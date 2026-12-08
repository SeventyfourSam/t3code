// @effect-diagnostics-next-line nodeBuiltinImport:off -- Incremental tail scan of Claude JSONL files uses fs open/read/stat.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Builds cross-platform paths to Claude session logs.
import * as NodePath from "node:path";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

export interface ActiveImageStats {
  readonly count: number;
  readonly bytes: number;
  readonly timestampsMs: ReadonlyArray<number>;
  readonly sessionFileBytes?: number;
}

interface ClaudeCursor {
  readonly filePath: string;
  byteOffset: number;
  count: number;
  bytes: number;
  timestampsMs: number[];
}

const claudeCursors = new Map<string, ClaudeCursor>();
const CHUNK_BYTES = 4 * 1024 * 1024;
const BASE64_IMAGE_RE = /"type"\s*:\s*"base64"|"media_type"\s*:\s*"image\//u;
const COMPACT_BOUNDARY_RE = /"subtype"\s*:\s*"compact_boundary"/u;
const TIMESTAMP_RE = /"timestamp"\s*:\s*"([^"]+)"/u;
const DATA_FIELD_RE = /"data"\s*:\s*"([A-Za-z0-9+/=]{64,})"/gu;

function findClaudeSessionFile(nativeSessionId: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/u.test(nativeSessionId)) return null;
  const projectsDir = NodePath.join(NodeOS.homedir(), ".claude", "projects");
  try {
    const entries = NodeFS.readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = NodePath.join(projectsDir, entry.name, `${nativeSessionId}.jsonl`);
      if (NodeFS.existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function parseLineImages(line: string): {
  readonly isCompactBoundary: boolean;
  readonly count: number;
  readonly bytes: number;
  readonly timestampMs: number | null;
} {
  if (COMPACT_BOUNDARY_RE.test(line)) {
    return { isCompactBoundary: true, count: 0, bytes: 0, timestampMs: null };
  }
  if (!BASE64_IMAGE_RE.test(line) || !line.includes('"image/')) {
    return { isCompactBoundary: false, count: 0, bytes: 0, timestampMs: null };
  }
  let count = 0;
  let bytes = 0;
  DATA_FIELD_RE.lastIndex = 0;
  for (let match = DATA_FIELD_RE.exec(line); match !== null; match = DATA_FIELD_RE.exec(line)) {
    const b64 = match[1];
    if (b64) {
      count += 1;
      bytes += Math.round((b64.length * 3) / 4);
    }
  }
  if (count === 0) {
    // Fallback when field order differs from regex capture: estimate from line length.
    count = 1;
    bytes = Math.round((line.length * 3) / 4);
  }
  const tsMatch = TIMESTAMP_RE.exec(line);
  const parsedTs = tsMatch?.[1] ? Date.parse(tsMatch[1]) : Number.NaN;
  return {
    isCompactBoundary: false,
    count,
    bytes,
    timestampMs: Number.isFinite(parsedTs) ? parsedTs : null,
  };
}

/**
 * Cold-starts by scanning backwards from EOF in 4 MB chunks until the last `compact_boundary`,
 * avoiding full-file scans on multi-GB JSONL histories.
 */
function findStartOffsetFromTail(fd: number, fileSize: number): number {
  if (fileSize <= CHUNK_BYTES) return 0;
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let pos = fileSize;
  let carry = "";
  while (pos > 0) {
    const readSize = Math.min(CHUNK_BYTES, pos);
    pos -= readSize;
    NodeFS.readSync(fd, buf, 0, readSize, pos);
    const chunkText = buf.subarray(0, readSize).toString("utf8") + carry;
    const markerIdx = chunkText.lastIndexOf('"compact_boundary"');
    if (markerIdx >= 0) {
      // Find the newline starting that compact_boundary line.
      const lineStart = chunkText.lastIndexOf("\n", markerIdx);
      const byteDelta = Buffer.byteLength(
        lineStart >= 0 ? chunkText.slice(0, lineStart + 1) : "",
        "utf8",
      );
      return pos + byteDelta;
    }
    carry = chunkText.slice(0, Math.min(256, chunkText.length));
  }
  return 0;
}

export function scanClaudeSessionImages(
  nativeSessionId: string,
  explicitFilePath?: string,
): ActiveImageStats | null {
  let cursor = claudeCursors.get(nativeSessionId);
  if (!cursor) {
    const resolved = explicitFilePath ?? findClaudeSessionFile(nativeSessionId);
    if (!resolved) return null;
    cursor = { filePath: resolved, byteOffset: 0, count: 0, bytes: 0, timestampsMs: [] };
    claudeCursors.set(nativeSessionId, cursor);
  }
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(cursor.filePath);
  } catch {
    claudeCursors.delete(nativeSessionId);
    return null;
  }

  const fileSize = stat.size;
  if (fileSize < cursor.byteOffset) {
    cursor.byteOffset = 0;
    cursor.count = 0;
    cursor.bytes = 0;
    cursor.timestampsMs = [];
  }
  if (fileSize === cursor.byteOffset) {
    return {
      count: cursor.count,
      bytes: cursor.bytes,
      timestampsMs: [...cursor.timestampsMs],
      sessionFileBytes: fileSize,
    };
  }

  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(cursor.filePath, "r");
    let offset = cursor.byteOffset;
    if (offset === 0 && fileSize > CHUNK_BYTES) {
      offset = findStartOffsetFromTail(fd, fileSize);
    }
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1024, fileSize - offset)));
    let remainder = "";
    while (offset < fileSize) {
      const toRead = Math.min(buf.length, fileSize - offset);
      const bytesRead = NodeFS.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const text = remainder + buf.subarray(0, bytesRead).toString("utf8");
      const lines = text.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        const parsed = parseLineImages(line);
        if (parsed.isCompactBoundary) {
          cursor.count = 0;
          cursor.bytes = 0;
          cursor.timestampsMs = [];
        } else if (parsed.count > 0) {
          cursor.count += parsed.count;
          cursor.bytes += parsed.bytes;
          const ts = parsed.timestampMs ?? stat.mtimeMs;
          for (let i = 0; i < parsed.count; i += 1) {
            cursor.timestampsMs.push(ts);
          }
        }
      }
    }
    if (remainder.trim().length > 0) {
      const parsed = parseLineImages(remainder);
      if (parsed.isCompactBoundary) {
        cursor.count = 0;
        cursor.bytes = 0;
        cursor.timestampsMs = [];
      } else if (parsed.count > 0) {
        cursor.count += parsed.count;
        cursor.bytes += parsed.bytes;
        const ts = parsed.timestampMs ?? stat.mtimeMs;
        for (let i = 0; i < parsed.count; i += 1) {
          cursor.timestampsMs.push(ts);
        }
      }
    }
    cursor.byteOffset = fileSize;
    return {
      count: cursor.count,
      bytes: cursor.bytes,
      timestampsMs: [...cursor.timestampsMs],
      sessionFileBytes: fileSize,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function extractNativeThreadId(providerThreadId: string): string | null {
  const marker = ":native-thread:";
  const idx = providerThreadId.lastIndexOf(marker);
  if (idx >= 0) {
    const raw = providerThreadId.slice(idx + marker.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return providerThreadId;
}

/**
 * Counts active images since the latest completed compaction for any provider.
 * Uses incremental JSONL tail scanning for Claude Code (capturing tool_result screenshots too)
 * and falls back to projection attachments/image_view items for other providers.
 */
export function inspectActiveThreadImages(input: {
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "driver"> & {
    readonly nativeThreadRef?: OrchestrationV2ProviderThread["nativeThreadRef"];
  };
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runs?: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId">>;
}): ActiveImageStats {
  if (input.providerThread.driver === "claudeAgent") {
    const nativeId =
      input.providerThread.nativeThreadRef?.nativeId ??
      extractNativeThreadId(input.providerThread.id);
    if (nativeId) {
      const scanned = scanClaudeSessionImages(nativeId);
      if (scanned !== null) return scanned;
    }
  }

  let compactedAtMs = 0;
  for (const item of input.turnItems) {
    if (item.type === "compaction" && item.status === "completed") {
      const ts = item.completedAt?.epochMilliseconds ?? item.updatedAt.epochMilliseconds;
      if (ts > compactedAtMs) compactedAtMs = ts;
    }
  }

  const runProviderThreadById =
    input.runs !== undefined
      ? new Map(input.runs.map((run) => [run.id, run.providerThreadId] as const))
      : null;

  let count = 0;
  let bytes = 0;
  const timestampsMs: number[] = [];

  for (const message of input.messages) {
    if (message.role !== "user") continue;
    const ts = message.createdAt.epochMilliseconds;
    if (ts <= compactedAtMs) continue;
    if (runProviderThreadById !== null && message.runId !== null) {
      const msgProviderThreadId = runProviderThreadById.get(message.runId);
      if (
        msgProviderThreadId !== undefined &&
        msgProviderThreadId !== null &&
        msgProviderThreadId !== input.providerThread.id
      ) {
        continue;
      }
    }
    for (const attachment of message.attachments ?? []) {
      if (attachment.type === "image") {
        count += 1;
        bytes += attachment.sizeBytes ?? 120_000;
        timestampsMs.push(ts);
      }
    }
  }

  return { count, bytes, timestampsMs };
}
