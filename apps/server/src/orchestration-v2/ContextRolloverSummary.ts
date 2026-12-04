// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tail-scanning native Claude/Antigravity JSONL files uses direct random-access fs reads.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolves provider session log paths across platforms.
import * as NodePath from "node:path";
import type { OrchestrationV2ProviderThread, OrchestrationV2TurnItem } from "@t3tools/contracts";

const TAIL_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_TAIL_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_SUMMARY_CHARS = 40_000;
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/u;

export const ROLLOVER_SUMMARY_REQUEST_PROMPT = [
  "Internal context-rollover handoff request (do NOT call any tools, do NOT edit files, do NOT run commands).",
  "Summarize the current conversation state so a fresh session can continue seamlessly without losing any active context.",
  "Include:",
  "1. Current active goal and exact user requirements/constraints.",
  "2. Completed work, key decisions, modified files, and verified facts.",
  "3. Any remaining open work, blockers, or exact next steps.",
  "Output the handoff summary directly in plain Markdown.",
].join("\n");

export function buildRolloverAnchorPrompt(summary: string): string {
  const trimmed = summary.trim().slice(0, MAX_SUMMARY_CHARS);
  return [
    "<context_rollover_handoff>",
    "This session continues an ongoing conversation in a fresh context window.",
    "Treat the following handoff summary as authoritative prior context.",
    "",
    trimmed,
    "</context_rollover_handoff>",
    "",
    "Acknowledge that you have absorbed this context in one short sentence. Do NOT call tools, do NOT run commands, and do NOT modify files.",
  ].join("\n");
}

function readTailLinesReverse(filePath: string, maxBytes = MAX_TAIL_SCAN_BYTES): string[] {
  let fd: number | undefined;
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return [];
    fd = NodeFS.openSync(filePath, "r");
    const totalToRead = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - totalToRead;
    const chunks: Buffer[] = [];
    let offset = startOffset;
    while (offset < stat.size) {
      const len = Math.min(TAIL_CHUNK_BYTES, stat.size - offset);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = NodeFS.readSync(fd, buf, 0, len, offset);
      if (bytesRead <= 0) break;
      chunks.push(bytesRead === len ? buf : buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const lines = text.split("\n");
    // Drop a potentially truncated first line when scanning only a tail window.
    if (startOffset > 0 && lines.length > 0) lines.shift();
    return lines.reverse();
  } catch {
    return [];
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

function extractMessageText(content: unknown): string | null {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (
        block !== null &&
        typeof block === "object" &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
      ) {
        parts.push(block.text);
      }
    }
    const joined = parts.join("\n").trim();
    return joined.length > 0 ? joined : null;
  }
  return null;
}

/** Reads the latest verbatim `isCompactSummary: true` entry from a Claude Code session JSONL. */
export function extractClaudeNativeSummaryFromFile(filePath: string): string | null {
  const lines = readTailLinesReverse(filePath);
  for (const raw of lines) {
    if (!raw || !raw.includes('"isCompactSummary"')) continue;
    try {
      const parsed = JSON.parse(raw) as {
        readonly isCompactSummary?: unknown;
        readonly message?: { readonly content?: unknown };
      };
      if (parsed.isCompactSummary !== true) continue;
      const text = extractMessageText(parsed.message?.content);
      if (text !== null) return text;
    } catch {
      continue;
    }
  }
  return null;
}

function stripAntigravityStaleTranscriptFooter(content: string): string {
  const footerIdx = content.lastIndexOf("\n# Conversation Logs\n");
  if (footerIdx < 0) return content.trim();
  const tail = content.slice(footerIdx);
  if (tail.includes("transcript.jsonl") || tail.includes("transcript_full.jsonl")) {
    return content.slice(0, footerIdx).trim();
  }
  return content.trim();
}

/** Reads the latest verbatim `CHECKPOINT` entry from an Antigravity `transcript_full.jsonl`. */
export function extractAntigravityNativeSummaryFromFile(filePath: string): string | null {
  const lines = readTailLinesReverse(filePath);
  for (const raw of lines) {
    if (!raw || !raw.includes('"CHECKPOINT"')) continue;
    try {
      const parsed = JSON.parse(raw) as {
        readonly type?: unknown;
        readonly content?: unknown;
      };
      if (parsed.type !== "CHECKPOINT" || typeof parsed.content !== "string") continue;
      const cleaned = stripAntigravityStaleTranscriptFooter(parsed.content);
      if (cleaned.length > 0) return cleaned;
    } catch {
      continue;
    }
  }
  return null;
}

function resolveNativeId(
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
): string | null {
  const fromRef = providerThread.nativeThreadRef?.nativeId;
  if (typeof fromRef === "string" && fromRef.trim().length > 0) {
    return fromRef.trim();
  }
  const marker = ":native-thread:";
  const idx = providerThread.id.lastIndexOf(marker);
  if (idx >= 0) {
    const raw = providerThread.id.slice(idx + marker.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function findClaudeSessionJsonl(nativeId: string, claudeHome?: string): string | null {
  if (!SAFE_ID_RE.test(nativeId)) return null;
  const home =
    claudeHome ?? process.env.CLAUDE_CONFIG_DIR ?? NodePath.join(NodeOS.homedir(), ".claude");
  const projectsDir = NodePath.join(home, "projects");
  try {
    for (const entry of NodeFS.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = NodePath.join(projectsDir, entry.name, `${nativeId}.jsonl`);
      if (NodeFS.existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function findAntigravityTranscriptFile(nativeId: string, stateDir?: string): string | null {
  if (!SAFE_ID_RE.test(nativeId) || !stateDir) return null;
  const agyRoot = NodePath.join(stateDir, "providers", "antigravity");
  try {
    for (const entry of NodeFS.readdirSync(agyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const logsDir = NodePath.join(
        agyRoot,
        entry.name,
        "antigravity-acp",
        "brain",
        nativeId,
        ".system_generated",
        "logs",
      );
      const fullPath = NodePath.join(logsDir, "transcript_full.jsonl");
      if (NodeFS.existsSync(fullPath)) return fullPath;
      const compactPath = NodePath.join(logsDir, "transcript.jsonl");
      if (NodeFS.existsSync(compactPath)) return compactPath;
    }
  } catch {
    return null;
  }
  return null;
}

export interface NativeCompactionSummaryResult {
  readonly summary: string;
  readonly source: "turn_item" | "claude_jsonl" | "antigravity_transcript";
}

/**
 * Resolves the verbatim compaction summary produced by the provider itself without calling any
 * auxiliary model. Returns null when the provider stores only opaque/encrypted compaction state
 * (e.g., Codex), signaling the caller to ask the current session's own model directly.
 */
export function resolveNativeCompactionSummary(input: {
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef">;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly stateDir?: string | undefined;
  readonly claudeHome?: string | undefined;
}): NativeCompactionSummaryResult | null {
  const { providerThread, turnItems } = input;

  // 1. Prefer verbatim summary already carried on the latest completed compaction item.
  let latestItemSummary: string | null = null;
  let latestItemTs = -1;
  for (const item of turnItems) {
    if (
      item.type === "compaction" &&
      item.status === "completed" &&
      (item.providerThreadId === undefined || item.providerThreadId === providerThread.id) &&
      typeof item.summary === "string" &&
      item.summary.trim().length > 0
    ) {
      const ts = item.completedAt?.epochMilliseconds ?? item.updatedAt.epochMilliseconds;
      if (ts >= latestItemTs) {
        latestItemTs = ts;
        latestItemSummary = item.summary.trim();
      }
    }
  }
  if (latestItemSummary !== null) {
    return { summary: latestItemSummary, source: "turn_item" };
  }

  const nativeId = resolveNativeId(providerThread);
  if (!nativeId) return null;

  // 2. Claude Code: read verbatim `isCompactSummary: true` entry from its session JSONL.
  if (providerThread.driver === "claudeAgent") {
    const jsonlPath = findClaudeSessionJsonl(nativeId, input.claudeHome);
    if (jsonlPath) {
      const summary = extractClaudeNativeSummaryFromFile(jsonlPath);
      if (summary !== null) {
        return { summary, source: "claude_jsonl" };
      }
    }
  }

  // 3. Antigravity: read verbatim `CHECKPOINT` entry from `transcript_full.jsonl`.
  if (providerThread.driver === "antigravity") {
    const transcriptPath = findAntigravityTranscriptFile(nativeId, input.stateDir);
    if (transcriptPath) {
      const summary = extractAntigravityNativeSummaryFromFile(transcriptPath);
      if (summary !== null) {
        return { summary, source: "antigravity_transcript" };
      }
    }
  }

  // 4. Codex (encrypted_content) or missing files: caller asks the active session's own model.
  return null;
}
