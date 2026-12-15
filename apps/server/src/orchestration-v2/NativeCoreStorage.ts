// oxlint-disable effecttsgo/node-builtin-import -- Sync FS/os/path helpers for local native session storage and bounded transcript reads.

/**
 * Shared synchronous filesystem and transcript helpers used by `ContextGuardianService.ts`,
 * `ContextRolloverService.ts`, `ThreadContextDetailsQuery.ts`, `ThreadRetentionService.ts`,
 * `ThreadSessionMetricsQuery.ts`, and `custom/orchestratorCustom.ts`.
 * Encapsulates local provider storage paths (Claude, Codex, Antigravity) with safe-ID and size bounds.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

// Restricts native session IDs before joining filesystem paths to block path traversal.
export const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/u;
const codexPathCache = new Map<string, string>();
export const readDir = (d: string) => {
  try {
    return NodeFS.readdirSync(d);
  } catch {
    return [];
  }
};
export const statSafe = (p: string) => {
  try {
    return NodeFS.statSync(p);
  } catch {
    return null;
  }
};
export const latestTurnUsage = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  ptId?: string | null,
) =>
  turns
    .flatMap((t) =>
      (ptId == null || t.providerThreadId === ptId) && t.tokenUsage ? [t.tokenUsage] : [],
    )
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];

export const toNonNeg = (v: number): number => Math.max(0, Math.round(Number.isFinite(v) ? v : 0));

export function resolveHomeDirs(i?: {
  readonly homeDir?: string | undefined;
  readonly claudeHome?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly geminiHome?: string | undefined;
}) {
  const h = i?.homeDir ?? NodeOS.homedir();
  return {
    claudeHome: i?.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || NodePath.join(h, ".claude")),
    codexHome: i?.codexHome ?? (process.env.CODEX_HOME || NodePath.join(h, ".codex")),
    geminiHome: i?.geminiHome ?? NodePath.join(h, ".gemini"),
  };
}

// Prefer strong nativeThreadRef.nativeId, falling back to the legacy `:native-thread:` suffix in providerThread.id.
export function resolveNativeId(
  pt: Pick<OrchestrationV2ProviderThread, "id"> & {
    readonly nativeThreadRef?: OrchestrationV2ProviderThread["nativeThreadRef"];
  },
): string | null {
  const ref = pt.nativeThreadRef?.nativeId?.trim();
  if (ref) return ref;
  const idx = pt.id.lastIndexOf(":native-thread:");
  if (idx < 0) return null;
  const raw = pt.id.slice(idx + 15);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export const latestCompactionAtMs = (items: ReadonlyArray<OrchestrationV2TurnItem>): number =>
  items.reduce(
    (max, i) =>
      i.type === "compaction" && i.status === "completed"
        ? Math.max(max, i.completedAt?.epochMilliseconds ?? i.updatedAt.epochMilliseconds)
        : max,
    0,
  );

export function findInSubdirs(rootDir: string, relPaths: ReadonlyArray<string>): string | null {
  for (const name of readDir(rootDir)) {
    const dir = NodePath.join(rootDir, name);
    if (!statSafe(dir)?.isDirectory()) continue;
    for (const rel of relPaths) {
      const p = NodePath.join(dir, rel);
      if (statSafe(p)?.isFile()) return p;
    }
  }
  return null;
}

export function readFileRangeSync(filePath: string, offset: number, length: number): string {
  if (length <= 0) return "";
  const fd = NodeFS.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    return buf.toString("utf8", 0, NodeFS.readSync(fd, buf, 0, length, offset));
  } finally {
    try {
      NodeFS.closeSync(fd);
    } catch {}
  }
}

// When slicing a tail window from oversized transcripts, drop the leading partial line to keep JSONL parseable.
export function readBoundedTailTextSync(
  filePath: string,
  maxFullBytes: number,
  tailBytes = maxFullBytes,
): string | null {
  const stat = statSafe(filePath);
  if (!stat?.isFile() || stat.size <= 0) return null;
  try {
    if (stat.size <= maxFullBytes) return NodeFS.readFileSync(filePath, "utf8");
    const start = Math.max(0, stat.size - tailBytes);
    const text = readFileRangeSync(filePath, start, stat.size - start);
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : text;
  } catch {
    return null;
  }
}

// Caps directory traversal at 10,000 entries to bound synchronous stat latency on large artifact trees.
function walkDirSizeSync(rootDir: string) {
  let [bytes, fileCount, visited] = [0, 0, 0];
  for (const queue = [rootDir]; queue.length > 0 && visited < 10_000;) {
    const cur = queue.pop()!;
    for (const name of readDir(cur)) {
      if (visited++ >= 10_000) break;
      const full = NodePath.join(cur, name);
      const info = statSafe(full);
      if (info?.isDirectory()) queue.push(full);
      else if (info?.isFile()) [bytes, fileCount] = [bytes + info.size, fileCount + 1];
    }
  }
  return { bytes, fileCount };
}

// Walks Codex YYYY/MM/DD session dirs newest-first and caches resolved rollout paths (max 512 entries).
function findCodexRolloutPathSync(root: string, nativeId: string): string | null {
  const cached = codexPathCache.get(nativeId);
  if (cached && NodeFS.existsSync(cached)) return cached;
  codexPathCache.delete(nativeId);
  const suffix = `${nativeId}.jsonl`;
  const desc = (d: string) => readDir(d).toSorted().toReversed();
  for (const y of desc(root)) {
    for (const m of desc(NodePath.join(root, y))) {
      for (const d of desc(NodePath.join(root, y, m))) {
        const dayDir = NodePath.join(root, y, m, d);
        const match = readDir(dayDir).find((n) => n.endsWith(suffix));
        if (!match) continue;
        const found = NodePath.join(dayDir, match);
        if (codexPathCache.size > 512) codexPathCache.clear();
        codexPathCache.set(nativeId, found);
        return found;
      }
    }
  }
  return null;
}

interface NativeLoc {
  readonly driver: string;
  readonly nativeId: string | null;
  readonly stateDir?: string | undefined;
  readonly claudeHome?: string | undefined;
  readonly codexHome?: string | undefined;
}

export function measureNativeCoreStorageSync(i: NativeLoc) {
  const { driver, nativeId, stateDir } = i;
  if (!nativeId || !SAFE_ID_RE.test(nativeId)) return { bytes: null, fileCount: 0 };
  const h = resolveHomeDirs(i);
  if (driver === "codex") {
    const p = findCodexRolloutPathSync(NodePath.join(h.codexHome, "sessions"), nativeId);
    const info = p ? statSafe(p) : null;
    return info?.isFile() ? { bytes: info.size, fileCount: 1 } : { bytes: 0, fileCount: 0 };
  }
  if (driver !== "claudeAgent" && !(driver === "antigravity" && stateDir))
    return { bytes: null, fileCount: 0 };
  const isClaude = driver === "claudeAgent";
  const root = isClaude
    ? NodePath.join(h.claudeHome, "projects")
    : NodePath.join(stateDir!, "providers", "antigravity");
  let [bytes, fileCount] = [0, 0];
  for (const sub of readDir(root)) {
    const j = isClaude ? statSafe(NodePath.join(root, sub, `${nativeId}.jsonl`)) : null;
    if (j?.isFile()) [bytes, fileCount] = [bytes + j.size, fileCount + 1];
    const dir = NodePath.join(
      root,
      sub,
      ...(isClaude ? [nativeId] : ["antigravity-acp", "brain", nativeId]),
    );
    if (statSafe(dir)?.isDirectory()) {
      const w = walkDirSizeSync(dir);
      [bytes, fileCount] = [bytes + w.bytes, fileCount + w.fileCount];
    }
  }
  return { bytes, fileCount };
}

export function resolveNativeCoreTranscriptPathSync(i: NativeLoc): string | null {
  const { driver, nativeId, stateDir } = i;
  if (!nativeId || !SAFE_ID_RE.test(nativeId)) return null;
  const h = resolveHomeDirs(i);
  if (driver === "claudeAgent")
    return findInSubdirs(NodePath.join(h.claudeHome, "projects"), [`${nativeId}.jsonl`]);
  if (driver === "codex")
    return findCodexRolloutPathSync(NodePath.join(h.codexHome, "sessions"), nativeId);
  // Prefer transcript_full.jsonl over compact transcript.jsonl when both exist in Antigravity brain logs.
  if (driver === "antigravity" && stateDir) {
    const logs = NodePath.join("antigravity-acp", "brain", nativeId, ".system_generated", "logs");
    return findInSubdirs(NodePath.join(stateDir, "providers", "antigravity"), [
      NodePath.join(logs, "transcript_full.jsonl"),
      NodePath.join(logs, "transcript.jsonl"),
    ]);
  }
  return null;
}
