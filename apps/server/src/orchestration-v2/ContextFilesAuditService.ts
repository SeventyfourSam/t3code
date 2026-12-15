// oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- Uses sync FS/crypto/os for fast local file statting and mtime-fingerprinted disk cache.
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

import { completeAuxText, extractJsonObject } from "../auxModel/AuxModelRouter.ts";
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

const inFlightAudits = new Map<string, Promise<void>>();
const recentErrors = new Map<
  string,
  { readonly fingerprint: string; readonly message: string; readonly failedAtMs: number }
>();

const toNonNeg = (value: number): number =>
  Math.max(0, Math.round(Number.isFinite(value) ? value : 0));

const normalizeProjectKey = (projectRoot: string | null): string => {
  if (!projectRoot) return "__global__";
  const normalized = NodePath.resolve(projectRoot);
  return NodePath.sep === "\\" ? normalized.toLowerCase() : normalized;
};

export const encodeClaudeProjectSlug = (projectRoot: string): string =>
  projectRoot.replace(/[^A-Za-z0-9]/gu, "-");

function resolveClaudeProjectMemoryDir(claudeHome: string, projectRoot: string): string | null {
  const projectsDir = NodePath.join(claudeHome, "projects");
  try {
    if (!NodeFS.existsSync(projectsDir)) return null;
    const expectedSlug = encodeClaudeProjectSlug(projectRoot);
    const exact = NodePath.join(projectsDir, expectedSlug, "memory");
    if (NodeFS.existsSync(exact)) return exact;
    const norm = expectedSlug.replace(/-+$/u, "").toLowerCase();
    for (const dirName of NodeFS.readdirSync(projectsDir)) {
      if (dirName.replace(/-+$/u, "").toLowerCase() === norm) {
        const memDir = NodePath.join(projectsDir, dirName, "memory");
        if (NodeFS.existsSync(memDir)) return memDir;
      }
    }
  } catch {}
  return null;
}

function classifyHealth(
  kind: OrchestrationV2ContextFileEntry["kind"],
  bytes: number,
  lines: number,
): "ok" | "warn" | "bloat" {
  if (kind === "memory_index") {
    const avg = lines > 0 ? bytes / lines : bytes;
    if (bytes > 4_096 || lines > 100 || (bytes > 2_048 && avg > 180)) return "bloat";
    if (bytes > 2_500 || lines > 70 || (bytes > 1_200 && avg > 150)) return "warn";
    return "ok";
  }
  if (kind === "instructions") {
    return bytes > 12_288 || lines > 300 ? "bloat" : bytes > 6_144 || lines > 160 ? "warn" : "ok";
  }
  if (kind === "rules") {
    return bytes > 6_144 || lines > 150 ? "bloat" : bytes > 3_072 || lines > 80 ? "warn" : "ok";
  }
  return bytes > 16_384 ? "bloat" : bytes > 8_192 ? "warn" : "ok";
}

function buildExcerpt(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_EXCERPT_HEAD_CHARS + MAX_EXCERPT_TAIL_CHARS + 40) return trimmed;
  return `${trimmed.slice(0, MAX_EXCERPT_HEAD_CHARS).trimEnd()}\n... [省略中间内容] ...\n${trimmed.slice(-MAX_EXCERPT_TAIL_CHARS).trimStart()}`;
}

function detectUpstreamRepoDoc(projectRoot: string, displayName: string, content: string): boolean {
  if (displayName !== "AGENTS.md" && displayName !== "CLAUDE.md") return false;
  try {
    const hasOssMarker = ["CONTRIBUTING.md", "LICENSE", "CODE_OF_CONDUCT.md"].some((f) =>
      NodeFS.existsSync(NodePath.join(projectRoot, f)),
    );
    return (
      hasOssMarker &&
      /CONTRIBUTING\.md|maintainers|Pull requests|open source|MIT license/iu.test(
        content.slice(0, 6_000),
      )
    );
  } catch {
    return false;
  }
}

function hasPathScopedFrontmatter(content: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content.slice(0, 1_000));
  return Boolean(match?.[1] && /^\s*paths\s*:/mu.test(match[1]));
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
        content = buf.toString("utf8", 0, NodeFS.readSync(fd, buf, 0, readLen, 0));
      } finally {
        NodeFS.closeSync(fd);
      }
    }
    const lines = content.length === 0 ? 0 : content.split(/\r?\n/u).length;
    const sampledTokens = estimateTextTokens(content);
    const estimatedTokens = toNonNeg(
      bytes > readLen && readLen > 0 ? sampledTokens * (bytes / readLen) : sampledTokens,
    );
    return {
      entry: {
        scope: input.scope,
        kind: input.kind,
        displayName: input.displayName,
        path: input.fullPath,
        bytes,
        lines: toNonNeg(lines),
        estimatedTokens,
        alwaysInjected:
          input.kind === "rules" && hasPathScopedFrontmatter(content)
            ? false
            : input.alwaysInjected,
        isUpstreamRepo:
          input.scope === "project" && input.projectRoot !== null
            ? detectUpstreamRepoDoc(input.projectRoot, input.displayName, content)
            : false,
        health: classifyHealth(input.kind, bytes, lines),
        updatedAt: DateTime.makeUnsafe(Math.round(stat.mtimeMs)),
      },
      mtimeMs: stat.mtimeMs,
      excerpt: buildExcerpt(content),
    };
  } catch {
    return null;
  }
}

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

  const listMarkdownFiles = (dir: string, limit?: number): ReadonlyArray<string> => {
    try {
      if (!NodeFS.existsSync(dir)) return [];
      const sorted = NodeFS.readdirSync(dir)
        .filter((name) => name.toLowerCase().endsWith(".md"))
        .toSorted();
      return limit === undefined ? sorted : sorted.slice(0, limit);
    } catch {
      return [];
    }
  };

  const inspectList = (
    scope: "global" | "project",
    projectRoot: string | null,
    items: ReadonlyArray<
      readonly [string, string, OrchestrationV2ContextFileEntry["kind"], boolean?]
    >,
  ) =>
    items.flatMap(([displayName, fullPath, kind, alwaysInjected = true]) => {
      const scanned = inspectOneFile({
        scope,
        kind,
        displayName,
        fullPath,
        alwaysInjected,
        projectRoot,
      });
      return scanned ? [scanned] : [];
    });

  const globalScanned = inspectList("global", null, [
    ["~/.claude/CLAUDE.md", NodePath.join(claudeHome, "CLAUDE.md"), "instructions"],
    ["~/.codex/AGENTS.md", NodePath.join(codexHome, "AGENTS.md"), "instructions"],
    ["~/.gemini/GEMINI.md", NodePath.join(geminiHome, "GEMINI.md"), "instructions"],
    ["~/.claude/MEMORY.md", NodePath.join(claudeHome, "MEMORY.md"), "memory_index"],
  ]);

  const projectPrimary: ScannedFileInternal[] = [];
  const projectTopics: ScannedFileInternal[] = [];
  if (input.projectRoot) {
    const root = input.projectRoot;
    const rulesDir = NodePath.join(root, ".claude", "rules");
    projectPrimary.push(
      ...inspectList("project", root, [
        ["AGENTS.md", NodePath.join(root, "AGENTS.md"), "instructions"],
        ["CLAUDE.md", NodePath.join(root, "CLAUDE.md"), "instructions"],
        ["CLAUDE.local.md", NodePath.join(root, "CLAUDE.local.md"), "instructions"],
        [".claude/CLAUDE.md", NodePath.join(root, ".claude", "CLAUDE.md"), "instructions"],
        ...listMarkdownFiles(rulesDir, MAX_RULES_FILES).map(
          (name) => [`.claude/rules/${name}`, NodePath.join(rulesDir, name), "rules"] as const,
        ),
      ]),
    );
    const memoryDir =
      resolveClaudeProjectMemoryDir(claudeHome, root) ??
      (input.fallbackProjectRoot && input.fallbackProjectRoot !== root
        ? resolveClaudeProjectMemoryDir(claudeHome, input.fallbackProjectRoot)
        : null);
    if (memoryDir) {
      for (const name of listMarkdownFiles(memoryDir)) {
        const isIndex = name.toUpperCase() === "MEMORY.MD";
        const item = inspectOneFile({
          scope: "project",
          kind: isIndex ? "memory_index" : "memory_topic",
          displayName: `memory/${name}`,
          fullPath: NodePath.join(memoryDir, name),
          alwaysInjected: isIndex,
          projectRoot: root,
        });
        if (item) (isIndex ? projectPrimary : projectTopics).push(item);
      }
    }
  }

  const sortedTopics = projectTopics.toSorted((a, b) => b.entry.bytes - a.entry.bytes);
  const visibleTopics = sortedTopics.filter(
    (item, idx) => item.entry.health !== "ok" || idx < MAX_TOPIC_FILES_SHOWN,
  );
  const allScanned = [...globalScanned, ...projectPrimary, ...sortedTopics];
  const fingerprint =
    allScanned.length === 0
      ? "empty"
      : NodeCrypto.createHash("sha256")
          .update(
            allScanned
              .map(
                (i) => `${i.entry.scope}|${i.entry.path}|${i.entry.bytes}|${Math.round(i.mtimeMs)}`,
              )
              .toSorted()
              .join("\n"),
          )
          .digest("hex")
          .slice(0, 20);

  const globalFiles = globalScanned.map((s) => s.entry);
  const projectFiles = [
    ...projectPrimary.map((s) => s.entry),
    ...visibleTopics.map((s) => s.entry),
  ];
  const sum = <T>(items: ReadonlyArray<T>, fn: (item: T) => number) =>
    items.reduce((acc, item) => acc + fn(item), 0);
  const memoryTopicTotalBytes = sum(sortedTopics, (s) => s.entry.bytes);

  return {
    section: {
      projectRoot: input.projectRoot,
      fingerprint,
      globalFiles,
      projectFiles,
      globalTotalBytes: toNonNeg(sum(globalFiles, (f) => f.bytes)),
      globalInjectedTokens: toNonNeg(
        sum(globalFiles, (f) => (f.alwaysInjected ? f.estimatedTokens : 0)),
      ),
      projectTotalBytes: toNonNeg(
        sum(projectPrimary, (s) => s.entry.bytes) + memoryTopicTotalBytes,
      ),
      projectInjectedTokens: toNonNeg(
        sum(projectPrimary, (s) => (s.entry.alwaysInjected ? s.entry.estimatedTokens : 0)),
      ),
      memoryTopicCount: toNonNeg(sortedTopics.length),
      memoryTopicTotalBytes: toNonNeg(memoryTopicTotalBytes),
    },
    allScanned,
  };
}

function readAuditCache(stateDir: string): PersistedAuditCache {
  try {
    const parsed = JSON.parse(
      NodeFS.readFileSync(NodePath.join(stateDir, AUDIT_CACHE_FILENAME), "utf8"),
    ) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PersistedAuditCache;
    }
  } catch {}
  return {};
}

function writeAuditCache(stateDir: string, cache: PersistedAuditCache): void {
  const filePath = NodePath.join(stateDir, AUDIT_CACHE_FILENAME);
  const entries = Object.entries(cache);
  const trimmed =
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
  } catch {}
}

function buildAuditUserPrompt(scan: ScanContextFilesResult): string {
  const lines = [
    `项目根目录: ${scan.section.projectRoot ?? "(无)"}`,
    `全局常驻估算: ${scan.section.globalInjectedTokens} tok (${scan.section.globalFiles.length} 个文件)`,
    `项目常驻估算: ${scan.section.projectInjectedTokens} tok; 子记忆: ${scan.section.memoryTopicCount} 个共 ${Math.round(scan.section.memoryTopicTotalBytes / 1024)} KB`,
    "",
    "=== 文件清单与节选 ===",
  ];
  const score = (item: ScannedFileInternal) =>
    (item.entry.health === "bloat" ? 100 : item.entry.health === "warn" ? 50 : 0) +
    (item.entry.alwaysInjected ? 20 : 0) +
    Math.min(19, Math.floor(item.entry.bytes / 2_048));
  let totalChars = lines.join("\n").length;
  for (const item of [...scan.allScanned].toSorted((a, b) => score(b) - score(a))) {
    const e = item.entry;
    const header = `\n[${e.scope}] ${e.displayName} | kind=${e.kind} | ${e.bytes}B | ${e.lines}行 | ~${e.estimatedTokens}tok | alwaysInjected=${e.alwaysInjected} | health=${e.health} | isUpstreamRepo=${e.isUpstreamRepo}`;
    if (totalChars + header.length > MAX_TOTAL_PROMPT_CHARS) break;
    lines.push(header);
    totalChars += header.length;
    if ((e.alwaysInjected || e.health !== "ok") && item.excerpt.length > 0) {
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

function parseAuditJson(rawText: string) {
  const parsed = extractJsonObject(rawText);
  if (!parsed) return null;
  const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const suggestions: OrchestrationV2ContextAuditSuggestion[] = [];
  if (Array.isArray(parsed.suggestions)) {
    for (const rawItem of parsed.suggestions) {
      if (suggestions.length >= MAX_SUGGESTIONS) break;
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const file = str(item.file);
      const action = str(item.action);
      const reason = str(item.reason);
      if (!file || !action || !reason) continue;
      const savingsRaw = str(item.estimatedSavings);
      suggestions.push({
        scope: item.scope === "global" ? "global" : "project",
        severity:
          item.severity === "high" || item.severity === "warn" || item.severity === "info"
            ? item.severity
            : "info",
        file: file.slice(0, 120),
        action: action.slice(0, 60),
        reason: reason.slice(0, 140),
        estimatedSavings:
          savingsRaw && savingsRaw.toLowerCase() !== "null" ? savingsRaw.slice(0, 40) : null,
      });
    }
  }
  return {
    globalSummary: str(parsed.globalSummary).slice(0, 140) || "未检测到需要处理的全局规则文件。",
    projectSummary: str(parsed.projectSummary).slice(0, 160) || "项目规则与记忆文件状态正常。",
    suggestions,
  };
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

const toAuditResult = (
  status: OrchestrationV2ContextFilesAudit["status"],
  fingerprint: string,
  cached: PersistedAuditRecord | null,
  error: string | null,
): OrchestrationV2ContextFilesAudit => ({
  status,
  fingerprint,
  auditedFingerprint: cached?.fingerprint ?? null,
  auditedAt: cached ? DateTime.makeUnsafe(Date.parse(cached.auditedAtIso) || Date.now()) : null,
  model: cached?.model ?? null,
  globalSummary: cached?.globalSummary ?? null,
  projectSummary: cached?.projectSummary ?? null,
  suggestions: cached?.suggestions ?? [],
  error,
});

export function resolveOrTriggerContextFilesAudit(input: {
  readonly stateDir: string;
  readonly scan: ScanContextFilesResult;
  readonly forceAudit?: boolean | undefined;
  readonly completer?: AuxAuditCompleter | undefined;
}): OrchestrationV2ContextFilesAudit {
  const { stateDir, scan, forceAudit = false } = input;
  const fingerprint = scan.section.fingerprint;
  if (scan.allScanned.length === 0 || fingerprint === "empty") {
    return toAuditResult("idle", fingerprint, null, null);
  }
  const projectKey = normalizeProjectKey(scan.section.projectRoot);
  const cached = readAuditCache(stateDir)[projectKey] ?? null;
  if (!forceAudit && cached?.fingerprint === fingerprint) {
    return toAuditResult("ready", fingerprint, cached, null);
  }
  const flightKey = `${projectKey}:${fingerprint}`;
  if (inFlightAudits.has(flightKey)) return toAuditResult("running", fingerprint, cached, null);
  const errState = recentErrors.get(projectKey);
  if (
    !forceAudit &&
    errState?.fingerprint === fingerprint &&
    Date.now() - errState.failedAtMs < ERROR_RETRY_COOLDOWN_MS
  ) {
    return toAuditResult("error", fingerprint, cached, errState.message);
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
        ...parsed,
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
  return toAuditResult("running", fingerprint, cached, null);
}

export function resetContextFilesAuditMemoryStateForTests(): void {
  inFlightAudits.clear();
  recentErrors.clear();
}

export async function waitForPendingContextFilesAuditsForTests(): Promise<void> {
  await Promise.all(inFlightAudits.values());
}
