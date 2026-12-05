// @effect-diagnostics globalDate:off nodeBuiltinImport:off -- Uses sync FS/crypto/os for fast local file statting and mtime-fingerprinted disk cache.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  OrchestrationV2ContextAuditSuggestion,
  OrchestrationV2ContextFileEntry,
  OrchestrationV2ContextFilesAudit,
  OrchestrationV2ContextFilesSection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { completeAuxText } from "../auxModel/AuxModelRouter.ts";
import { estimateTextTokens } from "./ThreadContextBreakdown.ts";

const AUDIT_CACHE_FILENAME = "context-files-audit-cache.json";
const MAX_CACHE_ENTRIES = 64;
const MAX_READ_BYTES_PER_FILE = 256 * 1024;
const MAX_EXCERPT_HEAD_CHARS = 1_100;
const MAX_EXCERPT_TAIL_CHARS = 350;
const MAX_TOTAL_PROMPT_CHARS = 12_000;
const AUDIT_TIMEOUT_MS = 25_000;
const ERROR_RETRY_COOLDOWN_MS = 60_000;
const MAX_TOPIC_FILES_SHOWN = 6;
const MAX_RULES_FILES = 20;
const MAX_SUGGESTIONS = 6;

const AUDIT_SYSTEM_PROMPT = `你是 AI 编程工具的上下文瘦身顾问。请分别总结全局和项目的规则/记忆文件（MEMORY.md、CLAUDE.md、AGENTS.md、GEMINI.md、.claude/rules/*.md 等），并给出简洁、可执行的中文优化建议。
严格输出合法 JSON（不要 markdown 代码块，不要多余解释）：
{
  "globalSummary": "一句简体中文总评全局规则文件状态（<=45字）",
  "projectSummary": "一句简体中文总评项目规则与记忆文件状态（<=50字）",
  "suggestions": [
    {
      "scope": "global" | "project",
      "severity": "info" | "warn" | "high",
      "file": "简短文件名",
      "action": "具体优化动作（<=16字，如：压回单行索引 / 归档超大历史文档 / 拆分按需规则 / 清理过时条目）",
      "reason": "简短原因（<=45字）",
      "estimatedSavings": "约省 2.1K tok 或 null"
    }
  ]
}
规则：
1. 重点识别常驻注入文件（alwaysInjected=true）的膨胀：例如 MEMORY.md 应保持精炼单行索引而不是长段落；CLAUDE.md / AGENTS.md 中低频细节应拆到按需文件。
2. 如果文件标记 isUpstreamRepo=true（开源项目原生规范），可以提示其常驻开销，但明确提醒不要盲目修改上游仓库文档（severity 最多用 info）。
3. 最多输出 6 条高价值建议，按收益从高到低排序；如果整体都很健康，suggestions 可以为空数组或仅 1 条 info。
4. 绝不编造不存在的文件名。`;

interface ScannedFileInternal {
  readonly entry: OrchestrationV2ContextFileEntry;
  readonly mtimeMs: number;
  readonly excerpt: string;
}

export interface ScanContextFilesResult {
  readonly section: OrchestrationV2ContextFilesSection;
  readonly allScanned: ReadonlyArray<ScannedFileInternal>;
}

interface PersistedAuditRecord {
  readonly fingerprint: string;
  readonly auditedAtIso: string;
  readonly model: string;
  readonly globalSummary: string;
  readonly projectSummary: string;
  readonly suggestions: ReadonlyArray<OrchestrationV2ContextAuditSuggestion>;
}

type PersistedAuditCache = Record<string, PersistedAuditRecord>;

interface AuditErrorState {
  readonly fingerprint: string;
  readonly message: string;
  readonly failedAtMs: number;
}

const inFlightAudits = new Map<string, Promise<void>>();
const recentErrors = new Map<string, AuditErrorState>();

const toNonNeg = (value: number): number =>
  Math.max(0, Math.round(Number.isFinite(value) ? value : 0));

function normalizeProjectKey(projectRoot: string | null): string {
  if (!projectRoot) return "__global__";
  const normalized = NodePath.resolve(projectRoot);
  return NodePath.sep === "\\" ? normalized.toLowerCase() : normalized;
}

/** Encodes a workspace path to Claude Code's ~/.claude/projects/<slug> convention. */
export function encodeClaudeProjectSlug(projectRoot: string): string {
  return projectRoot.replace(/[^A-Za-z0-9]/gu, "-");
}

function resolveClaudeProjectMemoryDir(claudeHome: string, projectRoot: string): string | null {
  const projectsDir = NodePath.join(claudeHome, "projects");
  try {
    if (!NodeFS.existsSync(projectsDir)) return null;
    const expectedSlug = encodeClaudeProjectSlug(projectRoot);
    const exactCandidate = NodePath.join(projectsDir, expectedSlug, "memory");
    if (NodeFS.existsSync(exactCandidate)) return exactCandidate;

    // Fallback case-insensitive match (Windows drive letter casing / trailing slash differences).
    const normalizedExpected = expectedSlug.replace(/-+$/u, "").toLowerCase();
    for (const dirName of NodeFS.readdirSync(projectsDir)) {
      if (dirName.replace(/-+$/u, "").toLowerCase() === normalizedExpected) {
        const memDir = NodePath.join(projectsDir, dirName, "memory");
        if (NodeFS.existsSync(memDir)) return memDir;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function classifyHealth(
  kind: OrchestrationV2ContextFileEntry["kind"],
  bytes: number,
  lines: number,
): "ok" | "warn" | "bloat" {
  switch (kind) {
    case "memory_index": {
      const avgBytesPerLine = lines > 0 ? bytes / lines : bytes;
      if (bytes > 4_096 || lines > 100 || (bytes > 2_048 && avgBytesPerLine > 180)) {
        return "bloat";
      }
      if (bytes > 2_500 || lines > 70 || (bytes > 1_200 && avgBytesPerLine > 150)) {
        return "warn";
      }
      return "ok";
    }
    case "instructions": {
      if (bytes > 12_288 || lines > 300) return "bloat";
      if (bytes > 6_144 || lines > 160) return "warn";
      return "ok";
    }
    case "rules": {
      if (bytes > 6_144 || lines > 150) return "bloat";
      if (bytes > 3_072 || lines > 80) return "warn";
      return "ok";
    }
    case "memory_topic": {
      if (bytes > 16_384) return "bloat";
      if (bytes > 8_192) return "warn";
      return "ok";
    }
  }
}

function buildExcerpt(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_EXCERPT_HEAD_CHARS + MAX_EXCERPT_TAIL_CHARS + 40) {
    return trimmed;
  }
  const head = trimmed.slice(0, MAX_EXCERPT_HEAD_CHARS).trimEnd();
  const tail = trimmed.slice(-MAX_EXCERPT_TAIL_CHARS).trimStart();
  return `${head}\n... [省略中间内容] ...\n${tail}`;
}

function detectUpstreamRepoDoc(projectRoot: string, displayName: string, content: string): boolean {
  if (displayName !== "AGENTS.md" && displayName !== "CLAUDE.md") return false;
  try {
    const hasOssMarker =
      NodeFS.existsSync(NodePath.join(projectRoot, "CONTRIBUTING.md")) ||
      NodeFS.existsSync(NodePath.join(projectRoot, "LICENSE")) ||
      NodeFS.existsSync(NodePath.join(projectRoot, "CODE_OF_CONDUCT.md"));
    if (!hasOssMarker) return false;
    return /CONTRIBUTING\.md|maintainers|Pull requests|open source|MIT license/iu.test(
      content.slice(0, 6_000),
    );
  } catch {
    return false;
  }
}

function hasPathScopedFrontmatter(content: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content.slice(0, 1_000));
  if (!match?.[1]) return false;
  return /^\s*paths\s*:/mu.test(match[1]);
}

function inspectOneFile(input: {
  readonly scope: "global" | "project";
  readonly kind: OrchestrationV2ContextFileEntry["kind"];
  readonly displayName: string;
  readonly fullPath: string;
  readonly alwaysInjected: boolean;
  readonly projectRoot: string | null;
}): ScannedFileInternal | null {
  try {
    const stat = NodeFS.statSync(input.fullPath);
    if (!stat.isFile()) return null;
    const bytes = toNonNeg(stat.size);
    const readLen = Math.min(bytes, MAX_READ_BYTES_PER_FILE);
    let content = "";
    if (readLen > 0) {
      const fd = NodeFS.openSync(input.fullPath, "r");
      try {
        const buf = Buffer.allocUnsafe(readLen);
        const got = NodeFS.readSync(fd, buf, 0, readLen, 0);
        content = buf.toString("utf8", 0, got);
      } finally {
        NodeFS.closeSync(fd);
      }
    }
    const lines = content.length === 0 ? 0 : content.split(/\r?\n/u).length;
    const sampledTokens = estimateTextTokens(content);
    const estimatedTokens =
      bytes > readLen && readLen > 0
        ? toNonNeg(sampledTokens * (bytes / readLen))
        : toNonNeg(sampledTokens);
    const isUpstreamRepo =
      input.scope === "project" && input.projectRoot !== null
        ? detectUpstreamRepoDoc(input.projectRoot, input.displayName, content)
        : false;
    const alwaysInjected =
      input.kind === "rules" && hasPathScopedFrontmatter(content) ? false : input.alwaysInjected;
    const health = classifyHealth(input.kind, bytes, lines);
    const updatedAt = DateTime.makeUnsafe(Math.round(stat.mtimeMs));

    return {
      entry: {
        scope: input.scope,
        kind: input.kind,
        displayName: input.displayName,
        path: input.fullPath,
        bytes,
        lines: toNonNeg(lines),
        estimatedTokens,
        alwaysInjected,
        isUpstreamRepo,
        health,
        updatedAt,
      },
      mtimeMs: stat.mtimeMs,
      excerpt: buildExcerpt(content),
    };
  } catch {
    return null;
  }
}

/** Scans global and project instruction/memory files and computes a deterministic mtime+size fingerprint. */
export function scanContextFiles(input: {
  readonly projectRoot: string | null;
  readonly fallbackProjectRoot?: string | null | undefined;
  readonly homeDir?: string | undefined;
  readonly claudeHome?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly geminiHome?: string | undefined;
}): ScanContextFilesResult {
  const home = input.homeDir ?? NodeOS.homedir();
  const claudeHome =
    input.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || NodePath.join(home, ".claude"));
  const codexHome = input.codexHome ?? (process.env.CODEX_HOME || NodePath.join(home, ".codex"));
  const geminiHome = input.geminiHome ?? NodePath.join(home, ".gemini");

  const globalScanned: Array<ScannedFileInternal> = [];
  const globalCandidates: ReadonlyArray<{
    readonly displayName: string;
    readonly fullPath: string;
    readonly kind: OrchestrationV2ContextFileEntry["kind"];
  }> = [
    {
      displayName: "~/.claude/CLAUDE.md",
      fullPath: NodePath.join(claudeHome, "CLAUDE.md"),
      kind: "instructions",
    },
    {
      displayName: "~/.codex/AGENTS.md",
      fullPath: NodePath.join(codexHome, "AGENTS.md"),
      kind: "instructions",
    },
    {
      displayName: "~/.gemini/GEMINI.md",
      fullPath: NodePath.join(geminiHome, "GEMINI.md"),
      kind: "instructions",
    },
    {
      displayName: "~/.claude/MEMORY.md",
      fullPath: NodePath.join(claudeHome, "MEMORY.md"),
      kind: "memory_index",
    },
  ];
  for (const candidate of globalCandidates) {
    const item = inspectOneFile({
      scope: "global",
      kind: candidate.kind,
      displayName: candidate.displayName,
      fullPath: candidate.fullPath,
      alwaysInjected: true,
      projectRoot: null,
    });
    if (item) globalScanned.push(item);
  }

  const projectPrimary: Array<ScannedFileInternal> = [];
  const projectTopics: Array<ScannedFileInternal> = [];

  if (input.projectRoot) {
    const root = input.projectRoot;
    const projectCandidates: ReadonlyArray<{
      readonly displayName: string;
      readonly fullPath: string;
      readonly kind: OrchestrationV2ContextFileEntry["kind"];
    }> = [
      {
        displayName: "AGENTS.md",
        fullPath: NodePath.join(root, "AGENTS.md"),
        kind: "instructions",
      },
      {
        displayName: "CLAUDE.md",
        fullPath: NodePath.join(root, "CLAUDE.md"),
        kind: "instructions",
      },
      {
        displayName: "CLAUDE.local.md",
        fullPath: NodePath.join(root, "CLAUDE.local.md"),
        kind: "instructions",
      },
      {
        displayName: ".claude/CLAUDE.md",
        fullPath: NodePath.join(root, ".claude", "CLAUDE.md"),
        kind: "instructions",
      },
    ];
    for (const candidate of projectCandidates) {
      const item = inspectOneFile({
        scope: "project",
        kind: candidate.kind,
        displayName: candidate.displayName,
        fullPath: candidate.fullPath,
        alwaysInjected: true,
        projectRoot: root,
      });
      if (item) projectPrimary.push(item);
    }

    const rulesDir = NodePath.join(root, ".claude", "rules");
    try {
      if (NodeFS.existsSync(rulesDir)) {
        const ruleNames = NodeFS.readdirSync(rulesDir)
          .filter((name) => name.toLowerCase().endsWith(".md"))
          .toSorted()
          .slice(0, MAX_RULES_FILES);
        for (const name of ruleNames) {
          const item = inspectOneFile({
            scope: "project",
            kind: "rules",
            displayName: `.claude/rules/${name}`,
            fullPath: NodePath.join(rulesDir, name),
            alwaysInjected: true,
            projectRoot: root,
          });
          if (item) projectPrimary.push(item);
        }
      }
    } catch {
      // Ignore unreadable rules directory.
    }

    const memoryDir =
      resolveClaudeProjectMemoryDir(claudeHome, root) ??
      (input.fallbackProjectRoot && input.fallbackProjectRoot !== root
        ? resolveClaudeProjectMemoryDir(claudeHome, input.fallbackProjectRoot)
        : null);
    if (memoryDir) {
      try {
        const names = NodeFS.readdirSync(memoryDir)
          .filter((name) => name.toLowerCase().endsWith(".md"))
          .toSorted();
        for (const name of names) {
          const isIndex = name.toUpperCase() === "MEMORY.MD";
          const item = inspectOneFile({
            scope: "project",
            kind: isIndex ? "memory_index" : "memory_topic",
            displayName: `memory/${name}`,
            fullPath: NodePath.join(memoryDir, name),
            alwaysInjected: isIndex,
            projectRoot: root,
          });
          if (!item) continue;
          if (isIndex) projectPrimary.push(item);
          else projectTopics.push(item);
        }
      } catch {
        // Ignore unreadable memory directory.
      }
    }
  }

  // Sort memory topics by size descending; show all flagged topics plus top largest up to MAX_TOPIC_FILES_SHOWN.
  const sortedTopics = projectTopics.toSorted((a, b) => b.entry.bytes - a.entry.bytes);
  const visibleTopics = sortedTopics.filter(
    (item, idx) => item.entry.health !== "ok" || idx < MAX_TOPIC_FILES_SHOWN,
  );

  const allScanned = [...globalScanned, ...projectPrimary, ...sortedTopics];
  const hash = NodeCrypto.createHash("sha256");
  const fpLines = allScanned
    .map(
      (item) =>
        `${item.entry.scope}|${item.entry.path}|${item.entry.bytes}|${Math.round(item.mtimeMs)}`,
    )
    .toSorted();
  hash.update(fpLines.join("\n"));
  const fingerprint = allScanned.length === 0 ? "empty" : hash.digest("hex").slice(0, 20);

  const globalFiles = globalScanned.map((s) => s.entry);
  const projectFiles = [
    ...projectPrimary.map((s) => s.entry),
    ...visibleTopics.map((s) => s.entry),
  ];

  const globalTotalBytes = globalFiles.reduce((sum, f) => sum + f.bytes, 0);
  const globalInjectedTokens = globalFiles
    .filter((f) => f.alwaysInjected)
    .reduce((sum, f) => sum + f.estimatedTokens, 0);
  const projectPrimaryBytes = projectPrimary.reduce((sum, s) => sum + s.entry.bytes, 0);
  const memoryTopicTotalBytes = sortedTopics.reduce((sum, s) => sum + s.entry.bytes, 0);
  const projectTotalBytes = projectPrimaryBytes + memoryTopicTotalBytes;
  const projectInjectedTokens = projectPrimary
    .filter((s) => s.entry.alwaysInjected)
    .reduce((sum, s) => sum + s.entry.estimatedTokens, 0);

  return {
    section: {
      projectRoot: input.projectRoot,
      fingerprint,
      globalFiles,
      projectFiles,
      globalTotalBytes: toNonNeg(globalTotalBytes),
      globalInjectedTokens: toNonNeg(globalInjectedTokens),
      projectTotalBytes: toNonNeg(projectTotalBytes),
      projectInjectedTokens: toNonNeg(projectInjectedTokens),
      memoryTopicCount: toNonNeg(sortedTopics.length),
      memoryTopicTotalBytes: toNonNeg(memoryTopicTotalBytes),
    },
    allScanned,
  };
}

function readAuditCache(stateDir: string): PersistedAuditCache {
  const filePath = NodePath.join(stateDir, AUDIT_CACHE_FILENAME);
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PersistedAuditCache;
    }
  } catch {
    // Missing or unreadable cache.
  }
  return {};
}

function writeAuditCache(stateDir: string, cache: PersistedAuditCache): void {
  const filePath = NodePath.join(stateDir, AUDIT_CACHE_FILENAME);
  const entries = Object.entries(cache);
  const trimmed: PersistedAuditCache =
    entries.length > MAX_CACHE_ENTRIES
      ? Object.fromEntries(
          entries
            .toSorted(([, a], [, b]) => b.auditedAtIso.localeCompare(a.auditedAtIso))
            .slice(0, MAX_CACHE_ENTRIES),
        )
      : cache;
  try {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    NodeFS.writeFileSync(tmpPath, JSON.stringify(trimmed, null, 2), "utf8");
    NodeFS.renameSync(tmpPath, filePath);
  } catch {
    // Best-effort cache write.
  }
}

function buildAuditUserPrompt(scan: ScanContextFilesResult): string {
  const lines: Array<string> = [
    `项目根目录: ${scan.section.projectRoot ?? "(无)"}`,
    `全局常驻估算: ${scan.section.globalInjectedTokens} tok (${scan.section.globalFiles.length} 个文件)`,
    `项目常驻估算: ${scan.section.projectInjectedTokens} tok; 子记忆: ${scan.section.memoryTopicCount} 个共 ${Math.round(scan.section.memoryTopicTotalBytes / 1024)} KB`,
    "",
    "=== 文件清单与节选 ===",
  ];

  // Prioritize always-injected and non-ok files first for excerpts.
  const ordered = [...scan.allScanned].toSorted((a, b) => {
    const score = (item: ScannedFileInternal) =>
      (item.entry.health === "bloat" ? 100 : item.entry.health === "warn" ? 50 : 0) +
      (item.entry.alwaysInjected ? 20 : 0) +
      Math.min(19, Math.floor(item.entry.bytes / 2_048));
    return score(b) - score(a);
  });

  let totalChars = lines.join("\n").length;
  for (const item of ordered) {
    const e = item.entry;
    const header = `\n[${e.scope}] ${e.displayName} | kind=${e.kind} | ${e.bytes}B | ${e.lines}行 | ~${e.estimatedTokens}tok | alwaysInjected=${e.alwaysInjected} | health=${e.health} | isUpstreamRepo=${e.isUpstreamRepo}`;
    if (totalChars + header.length > MAX_TOTAL_PROMPT_CHARS) break;
    lines.push(header);
    totalChars += header.length;

    const includeExcerpt = e.alwaysInjected || e.health !== "ok";
    if (includeExcerpt && item.excerpt.length > 0) {
      const remaining = MAX_TOTAL_PROMPT_CHARS - totalChars - 20;
      if (remaining > 200) {
        const snippet =
          item.excerpt.length > remaining ? `${item.excerpt.slice(0, remaining)}...` : item.excerpt;
        lines.push(snippet);
        totalChars += snippet.length + 1;
      }
    }
  }

  return lines.join("\n");
}

function parseAuditJson(rawText: string): {
  readonly globalSummary: string;
  readonly projectSummary: string;
  readonly suggestions: ReadonlyArray<OrchestrationV2ContextAuditSuggestion>;
} | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const globalSummary =
    typeof parsed.globalSummary === "string" && parsed.globalSummary.trim().length > 0
      ? parsed.globalSummary.trim().slice(0, 140)
      : "未检测到需要处理的全局规则文件。";
  const projectSummary =
    typeof parsed.projectSummary === "string" && parsed.projectSummary.trim().length > 0
      ? parsed.projectSummary.trim().slice(0, 160)
      : "项目规则与记忆文件状态正常。";

  const suggestions: Array<OrchestrationV2ContextAuditSuggestion> = [];
  if (Array.isArray(parsed.suggestions)) {
    for (const rawItem of parsed.suggestions) {
      if (suggestions.length >= MAX_SUGGESTIONS) break;
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const file = typeof item.file === "string" ? item.file.trim() : "";
      const action = typeof item.action === "string" ? item.action.trim() : "";
      const reason = typeof item.reason === "string" ? item.reason.trim() : "";
      if (!file || !action || !reason) continue;
      const scope = item.scope === "global" ? "global" : "project";
      const severity =
        item.severity === "high" || item.severity === "warn" || item.severity === "info"
          ? item.severity
          : "info";
      const estimatedSavings =
        typeof item.estimatedSavings === "string" &&
        item.estimatedSavings.trim().length > 0 &&
        item.estimatedSavings.trim().toLowerCase() !== "null"
          ? item.estimatedSavings.trim().slice(0, 40)
          : null;
      suggestions.push({
        scope,
        severity,
        file: file.slice(0, 120),
        action: action.slice(0, 60),
        reason: reason.slice(0, 140),
        estimatedSavings,
      });
    }
  }

  return { globalSummary, projectSummary, suggestions };
}

export type AuxAuditCompleter = (input: {
  readonly stateDir: string;
  readonly system: string;
  readonly prompt: string;
  readonly timeoutMs: number;
}) => Promise<{ readonly text: string; readonly model: string }>;

const defaultAuxCompleter: AuxAuditCompleter = async (input) => {
  const result = await completeAuxText(input.stateDir, {
    profile: "decision",
    system: input.system,
    messages: [{ role: "user", content: input.prompt }],
    maxTokens: 900,
    policyOverride: { totalTimeoutMs: input.timeoutMs },
  });
  return { text: result.text, model: result.model };
};

function toAuditResultFromCached(
  status: OrchestrationV2ContextFilesAudit["status"],
  fingerprint: string,
  cached: PersistedAuditRecord | null,
  error: string | null,
): OrchestrationV2ContextFilesAudit {
  return {
    status,
    fingerprint,
    auditedFingerprint: cached?.fingerprint ?? null,
    auditedAt: cached ? DateTime.makeUnsafe(Date.parse(cached.auditedAtIso) || Date.now()) : null,
    model: cached?.model ?? null,
    globalSummary: cached?.globalSummary ?? null,
    projectSummary: cached?.projectSummary ?? null,
    suggestions: cached?.suggestions ?? [],
    error,
  };
}

/**
 * Returns the cached 58597 audit for the current file fingerprint, or triggers a non-blocking
 * background audit immediately whenever any scanned rule/memory file changed (or forceAudit=true).
 */
export function resolveOrTriggerContextFilesAudit(input: {
  readonly stateDir: string;
  readonly scan: ScanContextFilesResult;
  readonly forceAudit?: boolean | undefined;
  readonly completer?: AuxAuditCompleter | undefined;
}): OrchestrationV2ContextFilesAudit {
  const { stateDir, scan, forceAudit = false } = input;
  const fingerprint = scan.section.fingerprint;
  if (scan.allScanned.length === 0 || fingerprint === "empty") {
    return toAuditResultFromCached("idle", fingerprint, null, null);
  }

  const projectKey = normalizeProjectKey(scan.section.projectRoot);
  const cache = readAuditCache(stateDir);
  const cached = cache[projectKey] ?? null;

  if (!forceAudit && cached && cached.fingerprint === fingerprint) {
    return toAuditResultFromCached("ready", fingerprint, cached, null);
  }

  const flightKey = `${projectKey}:${fingerprint}`;
  if (inFlightAudits.has(flightKey)) {
    return toAuditResultFromCached("running", fingerprint, cached, null);
  }

  const errState = recentErrors.get(projectKey);
  if (
    !forceAudit &&
    errState &&
    errState.fingerprint === fingerprint &&
    Date.now() - errState.failedAtMs < ERROR_RETRY_COOLDOWN_MS
  ) {
    return toAuditResultFromCached("error", fingerprint, cached, errState.message);
  }

  const completer = input.completer ?? defaultAuxCompleter;
  const prompt = buildAuditUserPrompt(scan);
  const runPromise = (async () => {
    try {
      const response = await completer({
        stateDir,
        system: AUDIT_SYSTEM_PROMPT,
        prompt,
        timeoutMs: AUDIT_TIMEOUT_MS,
      });
      const parsed = parseAuditJson(response.text);
      if (!parsed) {
        recentErrors.set(projectKey, {
          fingerprint,
          message: "辅助模型返回格式无法解析",
          failedAtMs: Date.now(),
        });
        return;
      }
      const nextCache = readAuditCache(stateDir);
      nextCache[projectKey] = {
        fingerprint,
        auditedAtIso: new Date().toISOString(),
        model: response.model,
        globalSummary: parsed.globalSummary,
        projectSummary: parsed.projectSummary,
        suggestions: parsed.suggestions,
      };
      writeAuditCache(stateDir, nextCache);
      recentErrors.delete(projectKey);
    } catch (error) {
      recentErrors.set(projectKey, {
        fingerprint,
        message: error instanceof Error ? error.message : String(error),
        failedAtMs: Date.now(),
      });
    } finally {
      inFlightAudits.delete(flightKey);
    }
  })();

  inFlightAudits.set(flightKey, runPromise);
  return toAuditResultFromCached("running", fingerprint, cached, null);
}

/** Test helper to clear in-memory in-flight/error maps between unit tests. */
export function resetContextFilesAuditMemoryStateForTests(): void {
  inFlightAudits.clear();
  recentErrors.clear();
}

/** Test helper to await all currently running background audits deterministically. */
export async function waitForPendingContextFilesAuditsForTests(): Promise<void> {
  await Promise.all(inFlightAudits.values());
}
