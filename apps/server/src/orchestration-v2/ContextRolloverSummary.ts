// oxlint-disable effecttsgo/node-builtin-import -- Tail-scanning native Claude/Antigravity JSONL files uses direct random-access fs and path helpers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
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
  return [
    "<context_rollover_handoff>",
    "This session continues an ongoing conversation in a fresh context window.",
    "Treat the following handoff summary as authoritative prior context.",
    "",
    summary.trim().slice(0, MAX_SUMMARY_CHARS),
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
    const startOffset = stat.size - Math.min(stat.size, maxBytes);
    const chunks: Buffer[] = [];
    for (let offset = startOffset; offset < stat.size;) {
      const len = Math.min(TAIL_CHUNK_BYTES, stat.size - offset);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = NodeFS.readSync(fd, buf, 0, len, offset);
      if (bytesRead <= 0) break;
      chunks.push(bytesRead === len ? buf : buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const lines = Buffer.concat(chunks).toString("utf8").split("\n");
    if (startOffset > 0 && lines.length > 0) lines.shift();
    return lines.reverse();
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {}
    }
  }
}

function extractMessageText(content: unknown): string | null {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim() || null;
}

export function extractClaudeNativeSummaryFromFile(filePath: string): string | null {
  for (const raw of readTailLinesReverse(filePath)) {
    if (!raw.includes('"isCompactSummary"')) continue;
    try {
      const parsed = JSON.parse(raw) as {
        readonly isCompactSummary?: unknown;
        readonly message?: { readonly content?: unknown };
      };
      if (parsed.isCompactSummary !== true) continue;
      const text = extractMessageText(parsed.message?.content);
      if (text !== null) return text;
    } catch {}
  }
  return null;
}

export function extractAntigravityNativeSummaryFromFile(filePath: string): string | null {
  for (const raw of readTailLinesReverse(filePath)) {
    if (!raw.includes('"CHECKPOINT"')) continue;
    try {
      const parsed = JSON.parse(raw) as { readonly type?: unknown; readonly content?: unknown };
      if (parsed.type !== "CHECKPOINT" || typeof parsed.content !== "string") continue;
      const footerIdx = parsed.content.lastIndexOf("\n# Conversation Logs\n");
      const tail = footerIdx >= 0 ? parsed.content.slice(footerIdx) : "";
      const cleaned =
        footerIdx >= 0 &&
        (tail.includes("transcript.jsonl") || tail.includes("transcript_full.jsonl"))
          ? parsed.content.slice(0, footerIdx).trim()
          : parsed.content.trim();
      if (cleaned) return cleaned;
    } catch {}
  }
  return null;
}

function resolveNativeId(
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
): string | null {
  const fromRef = providerThread.nativeThreadRef?.nativeId?.trim();
  if (fromRef) return fromRef;
  const marker = ":native-thread:";
  const idx = providerThread.id.lastIndexOf(marker);
  if (idx < 0) return null;
  const raw = providerThread.id.slice(idx + marker.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function findInSubdirs(rootDir: string, relPaths: ReadonlyArray<string>): string | null {
  try {
    for (const entry of NodeFS.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const rel of relPaths) {
        const candidate = NodePath.join(rootDir, entry.name, rel);
        if (NodeFS.existsSync(candidate)) return candidate;
      }
    }
  } catch {}
  return null;
}

export interface NativeCompactionSummaryResult {
  readonly summary: string;
  readonly source: "turn_item" | "claude_jsonl" | "antigravity_transcript";
}

export function resolveNativeCompactionSummary(input: {
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef">;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly stateDir?: string | undefined;
  readonly claudeHome?: string | undefined;
}): NativeCompactionSummaryResult | null {
  const { providerThread, turnItems } = input;
  let latestItemSummary: string | null = null;
  let latestItemTs = -1;
  for (const item of turnItems) {
    if (
      item.type === "compaction" &&
      item.status === "completed" &&
      (item.providerThreadId === undefined || item.providerThreadId === providerThread.id) &&
      typeof item.summary === "string" &&
      item.summary.trim()
    ) {
      const ts = item.completedAt?.epochMilliseconds ?? item.updatedAt.epochMilliseconds;
      if (ts >= latestItemTs) {
        latestItemTs = ts;
        latestItemSummary = item.summary.trim();
      }
    }
  }
  if (latestItemSummary !== null) return { summary: latestItemSummary, source: "turn_item" };

  const nativeId = resolveNativeId(providerThread);
  if (!nativeId || !SAFE_ID_RE.test(nativeId)) return null;

  if (providerThread.driver === "claudeAgent") {
    const home =
      input.claudeHome ??
      process.env.CLAUDE_CONFIG_DIR ??
      NodePath.join(NodeOS.homedir(), ".claude");
    const jsonlPath = findInSubdirs(NodePath.join(home, "projects"), [`${nativeId}.jsonl`]);
    const summary = jsonlPath ? extractClaudeNativeSummaryFromFile(jsonlPath) : null;
    if (summary !== null) return { summary, source: "claude_jsonl" };
  }

  if (providerThread.driver === "antigravity" && input.stateDir) {
    const base = NodePath.join("antigravity-acp", "brain", nativeId, ".system_generated", "logs");
    const transcriptPath = findInSubdirs(
      NodePath.join(input.stateDir, "providers", "antigravity"),
      [NodePath.join(base, "transcript_full.jsonl"), NodePath.join(base, "transcript.jsonl")],
    );
    const summary = transcriptPath ? extractAntigravityNativeSummaryFromFile(transcriptPath) : null;
    if (summary !== null) return { summary, source: "antigravity_transcript" };
  }

  return null;
}
