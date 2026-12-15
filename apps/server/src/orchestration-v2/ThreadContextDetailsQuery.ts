// oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- Sync FS/crypto/path for bounded transcript analysis and mtime-fingerprinted context-file audit cache.

/**
 * Custom read-model query registered in `custom/runtimeLayerCustom.ts` and exposed via `custom/wsCustom.ts`.
 * Computes active context-window token breakdown from native transcripts (or projection fallback),
 * scans global/project instruction and memory markdown files, and manages async aux-model context audits
 * persisted to `context-files-audit-cache.json` under `config.stateDir`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as C from "@t3tools/contracts";
import { OrchestrationV2GetThreadContextDetailsError as DetailsErr } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { completeAuxText, extractJsonObject } from "../auxModel/AuxModelRouter.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as NS from "./NativeCoreStorage.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const nn = NS.toNonNeg;
const join = NodePath.join;
const toInt = (v: number) => Math.round(Number.isFinite(v) ? v : 0);
const asRec = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : null);
const asStr = (v: unknown, fb = "") => (typeof v === "string" ? v : fb);
const asNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? nn(v) : null);
const str = (v: unknown) => {
  if (v == null || typeof v === "string") return v ?? "";
  try {
    return JSON.stringify(v);
  } catch {
    return "";
  }
};
const DRIVERS = { antigravity: "antigravity", claudeAgent: "claudeAgent", codex: "codex" } as const;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) < 0x80) ascii += 1;
  return Math.max(1, Math.round(ascii / 4 + (text.length - ascii) / 1.5));
}

export function analyzeThreadContextBreakdown(input: {
  readonly driver: C.ProviderDriverKind | null;
  readonly model: string | null;
  readonly activeProviderThreadId: C.ProviderThreadId | null;
  readonly transcriptPath: string | null;
  readonly providerTurns: ReadonlyArray<C.OrchestrationV2ProviderTurn>;
  readonly messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<C.OrchestrationV2TurnItem>;
}): C.OrchestrationV2ThreadContextBreakdown {
  const b0 = () => ({ bytes: 0, tokens: 0 });
  const mk = () => ({
    firstIn: null as number | null,
    firstUser: 0,
    conversation: b0(),
    toolCalls: b0(),
    toolOutputs: b0(),
    reasoning: b0(),
    tools: new Map<string, { calls: number; bytes: number; tokens: number }>(),
    steps: [] as C.OrchestrationV2ContextStepGrowth[],
  });
  let [s, lastIn, lastCache, prevIn, seq] = [
    mk(),
    null as number | null,
    null as number | null,
    null as number | null,
    0,
  ];
  const reset = (clearPrev = true) => {
    s = mk();
    if (clearPrev) prevIn = null;
  };
  const add = (b: { bytes: number; tokens: number }, text: string | null | undefined) => {
    if (!text) return 0;
    const tok = estimateTextTokens(text);
    b.bytes += Buffer.byteLength(text, "utf8");
    b.tokens += tok;
    return tok;
  };
  const tool = (raw: string | null | undefined, text: string | null | undefined, inc: boolean) => {
    const name = (raw ?? "").trim().replace(/^mcp__?t3-code__?/u, "t3:") || "unknown";
    const cur = s.tools.get(name) ?? { calls: 0, bytes: 0, tokens: 0 };
    if (inc) cur.calls += 1;
    add(cur, text);
    s.tools.set(name, cur);
  };
  const call = (n: string, a: string) => {
    add(s.toolCalls, `${n} ${a}`);
    tool(n, a, true);
  };
  const out = (n: string, t: string) => {
    add(s.toolOutputs, t);
    tool(n, t, false);
  };
  const step = (inputTokens: number, cacheReadTokens: number | null, idx?: number) => {
    s.firstIn ??= inputTokens;
    s.steps.push({
      stepIndex: idx ?? ++seq,
      inputTokens,
      deltaTokens: toInt(prevIn === null ? 0 : inputTokens - prevIn),
      cacheReadTokens,
    });
    [lastIn, lastCache, prevIn] = [inputTokens, cacheReadTokens, inputTokens];
  };

  const activeId = input.activeProviderThreadId;
  const turns = input.providerTurns
    .filter((t) => activeId === null || t.providerThreadId === activeId)
    .toSorted((a, b) =>
      (a.tokenUsage?.updatedAt ?? "").localeCompare(b.tokenUsage?.updatedAt ?? ""),
    );
  const latestUsage = turns.findLast((t) => t.tokenUsage)?.tokenUsage ?? null;
  const raw = input.transcriptPath
    ? NS.readBoundedTailTextSync(input.transcriptPath, 16 * 1024 * 1024, 8 * 1024 * 1024)
    : null;
  const drv = input.driver;
  const source: C.OrchestrationV2ThreadContextBreakdown["source"] =
    raw && drv && drv in DRIVERS ? DRIVERS[drv as keyof typeof DRIVERS] : "projection";

  if (source !== "projection") {
    const toolById = new Map<string, string>();
    const regTool = (id: unknown, name: unknown, args: unknown) => {
      const n = asStr(name, "tool");
      if (typeof id === "string") toolById.set(id, n);
      call(n, str(args));
    };
    const resTool = (id: unknown, fb: string, text: unknown) =>
      out(toolById.get(asStr(id)) ?? fb, str(text));
    let pending: string[] = [];
    for (const line of raw!.split("\n")) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = asStr(obj.type);
      if (source === "antigravity") {
        if (type === "USER_INPUT") {
          pending = [];
          const tok = add(s.conversation, str(obj.content));
          if (s.firstIn === null) s.firstUser += tok;
        } else if (type === "PLANNER_RESPONSE") {
          seq += 1;
          const [unc, cache] = [asNum(obj.input_tokens), asNum(obj.cache_read_tokens)];
          const total = unc !== null || cache !== null ? nn((unc ?? 0) + (cache ?? 0)) : null;
          // Antigravity transcripts lack an explicit compaction marker; a >35% input-token drop after 15k
          // signals an implicit context reset, keeping prevIn so step deltas still reflect the drop.
          if (total !== null && prevIn !== null && prevIn > 15_000 && total < prevIn * 0.65) {
            reset(false);
            pending = [];
          }
          if (total) step(total, cache, asNum(obj.step_index) ?? seq);
          if (typeof obj.content === "string") add(s.conversation, obj.content);
          if (typeof obj.thinking === "string") add(s.reasoning, obj.thinking);
          pending = [];
          for (const c of Array.isArray(obj.tool_calls) ? obj.tool_calls : []) {
            const r = asRec(c);
            if (!r) continue;
            const n = asStr(r.name, "tool");
            call(n, str(r.args ?? r.arguments));
            pending.push(n);
          }
        } else if (type === "GENERIC" || type.includes("TOOL") || type.includes("COMMAND")) {
          out(pending.shift() ?? (type === "GENERIC" ? "tool_result" : type), str(obj.content));
        }
      } else if (source === "claudeAgent") {
        if (type === "system" && asStr(obj.subtype) === "compact_boundary") {
          reset();
          toolById.clear();
          continue;
        }
        const msg = asRec(obj.message);
        if (!msg) continue;
        if (type === "assistant") {
          const u = asRec(msg.usage);
          const cache = asNum(u?.cache_read_input_tokens) ?? 0;
          const tot = u
            ? nn((asNum(u.input_tokens) ?? 0) + cache + (asNum(u.cache_creation_input_tokens) ?? 0))
            : 0;
          if (tot > 0) step(tot, cache);
        }
        if (typeof msg.content === "string") {
          const tok = add(s.conversation, msg.content);
          if (type === "user" && s.firstIn === null) s.firstUser += tok;
        } else if (Array.isArray(msg.content)) {
          for (const blk of msg.content) {
            const b = asRec(blk);
            const bt = asStr(b?.type);
            if (!b) continue;
            if (bt === "text" && typeof b.text === "string") add(s.conversation, b.text);
            else if (bt === "thinking" && typeof b.thinking === "string")
              add(s.reasoning, b.thinking);
            else if (bt === "tool_use") regTool(b.id, b.name, b.input);
            else if (bt === "tool_result") resTool(b.tool_use_id, "tool_result", b.content);
          }
        }
      } else {
        const p = asRec(obj.payload);
        if (!p) continue;
        const pt = asStr(p.type);
        if (type === "event_msg" && pt === "context_compacted") {
          reset();
          toolById.clear();
        } else if (type === "event_msg" && pt === "token_count") {
          const last = asRec(asRec(p.info)?.last_token_usage);
          const inp = asNum(last?.input_tokens);
          if (inp && inp !== prevIn) step(inp, asNum(last?.cached_input_tokens));
        } else if (type === "response_item") {
          if (pt === "message" && asStr(p.role) !== "developer" && asStr(p.role) !== "system")
            add(s.conversation, str(p.content));
          else if (pt === "reasoning") add(s.reasoning, str(p.summary ?? p.content));
          else if (pt === "function_call" || pt === "custom_tool_call")
            regTool(p.call_id, p.name, p.arguments ?? p.input);
          else if (pt === "function_call_output" || pt === "custom_tool_call_output")
            resTool(p.call_id, "tool_output", p.output);
        }
      }
    }
  } else {
    for (const msg of input.messages) add(s.conversation, msg.text);
    for (const it of input.turnItems) {
      if (activeId !== null && it.providerThreadId !== null && it.providerThreadId !== activeId)
        continue;
      if (it.type === "reasoning") add(s.reasoning, it.text);
      else if (it.type === "command_execution") {
        call("command", it.input);
        out("command", it.output ?? "");
      } else if (it.type === "dynamic_tool") {
        const n = it.toolName ?? "dynamic_tool";
        call(n, str(it.input));
        out(n, str(it.output));
      } else if (it.type === "file_change") {
        call("file_change", it.diffStr ?? it.newStr ?? it.fileName);
      } else if (it.type === "file_search" || it.type === "web_search") {
        const d = `${it.type === "file_search" ? (it.pattern ?? "") : str(it.patterns)} ${str(it.results)}`;
        add(s.toolOutputs, d);
        tool(it.type, d, true);
      }
    }
    for (const turn of turns) {
      const tok = turn.tokenUsage?.usedTokens ?? turn.tokenUsage?.inputTokens;
      if (tok && tok > 0) {
        const c = turn.tokenUsage?.cachedInputTokens;
        step(nn(tok), c !== undefined ? nn(c) : null);
      }
    }
    [s.firstIn, lastIn, lastCache] = [null, null, null];
  }

  const usedTokens = nn(lastIn ?? latestUsage?.usedTokens ?? latestUsage?.inputTokens ?? 0);
  const maxRaw = latestUsage?.maxTokens ?? latestUsage?.effectiveLimitTokens;
  const cache = lastCache ?? latestUsage?.cachedInputTokens ?? null;
  const deltas = s.steps.slice(1).filter((x) => x.deltaTokens >= -5_000);
  // Reconcile heuristic bucket tokens against reported usedTokens: cap base_overhead using the first
  // observed prompt delta (firstIn - firstUser), or proportionally scale buckets if estimates overshoot.
  const buckets = [
    { key: "tool_outputs" as const, ...s.toolOutputs },
    { key: "tool_calls" as const, ...s.toolCalls },
    { key: "reasoning" as const, ...s.reasoning },
    { key: "conversation" as const, ...s.conversation },
  ];
  const rawHist = buckets.reduce((a, b) => a + b.tokens, 0);
  const cap = s.firstIn !== null ? Math.max(0, s.firstIn - s.firstUser) : null;
  let [base, other] = [0, 0];
  if (usedTokens > 0) {
    if (rawHist <= usedTokens) {
      const rem = usedTokens - rawHist;
      base = cap && rem > cap ? cap : rem;
      other = rem - base;
    } else for (const b of buckets) b.tokens = nn(b.tokens * (usedTokens / rawHist));
  }
  const segs = [
    { key: "base_overhead" as const, tokens: nn(base), bytes: nn(base * 4) },
    ...buckets.map((b) => ({ key: b.key, tokens: nn(b.tokens), bytes: nn(b.bytes) })),
    { key: "other" as const, tokens: nn(other), bytes: nn(other * 4) },
  ].filter((x) => x.tokens > 0);
  const denom = Math.max(
    1,
    segs.reduce((a, x) => a + x.tokens, 0),
  );

  return {
    source,
    driver: drv,
    model: input.model,
    usedTokens,
    maxTokens: maxRaw != null ? nn(maxRaw) : null,
    cacheHitPct:
      usedTokens > 0 && cache !== null
        ? Math.min(100, Math.round((cache / usedTokens) * 100))
        : null,
    avgDeltaPerStep:
      deltas.length > 0
        ? toInt(deltas.reduce((a, b) => a + b.deltaTokens, 0) / deltas.length)
        : null,
    stepCount: s.steps.length,
    segments: segs.map((x) => ({
      ...x,
      sharePct: Math.min(100, Math.round((x.tokens / denom) * 100)),
    })),
    topTools: [...s.tools.entries()]
      .map(([toolName, x]) => ({
        toolName,
        calls: nn(x.calls),
        tokens: nn(x.tokens),
        bytes: nn(x.bytes),
      }))
      .filter((x) => x.tokens > 0 || x.calls > 0)
      .toSorted((a, b) => b.tokens - a.tokens || b.calls - a.calls)
      .slice(0, 6),
    recentGrowth: s.steps.slice(-6),
  };
}

const AUDIT_CACHE_FILE = "context-files-audit-cache.json";
const AUDIT_SYSTEM_PROMPT = `你是 AI 编程工具的上下文瘦身顾问。请分别总结全局和项目的规则/记忆文件（MEMORY.md、CLAUDE.md、AGENTS.md、GEMINI.md、.claude/rules/*.md 等），并给出简洁、可执行的中文优化建议。
严格输出合法 JSON（不要 markdown 代码块，不要多余解释）：
{"globalSummary":"一句简体中文总评全局规则文件状态（<=45字）","projectSummary":"一句简体中文总评项目规则与记忆文件状态（<=50字）","suggestions":[{"scope":"global"|"project","severity":"info"|"warn"|"high","file":"简短文件名","action":"具体优化动作（<=16字，如：压回单行索引 / 归档超大历史文档 / 拆分按需规则 / 清理过时条目）","reason":"简短原因（<=45字）","estimatedSavings":"约省 2.1K tok 或 null"}]}
规则：
1. 重点识别常驻注入文件（alwaysInjected=true）的膨胀：例如 MEMORY.md 应保持精炼单行索引而不是长段落；CLAUDE.md / AGENTS.md 中低频细节应拆到按需文件。
2. 如果文件标记 isUpstreamRepo=true（开源项目原生规范），可以提示其常驻开销，但明确提醒不要盲目修改上游仓库文档（severity 最多用 info）。
3. 最多输出 6 条高价值建议，按收益从高到低排序；如果整体都很健康，suggestions 可以为空数组或仅 1 条 info。
4. 绝不编造不存在的文件名。`;

type ScannedFile = {
  readonly entry: C.OrchestrationV2ContextFileEntry;
  readonly mtimeMs: number;
  readonly excerpt: string;
};
type AuditCacheRecord = {
  readonly fingerprint: string;
  readonly auditedAtIso: string;
  readonly model: string;
  readonly globalSummary: string;
  readonly projectSummary: string;
  readonly suggestions: ReadonlyArray<C.OrchestrationV2ContextAuditSuggestion>;
};
export type ScanContextFilesResult = ReturnType<typeof scanContextFiles>;
const inFlightAudits = new Map<string, Promise<void>>();
const recentErrors = new Map<
  string,
  { fingerprint: string; message: string; failedAtMs: number }
>();

export const encodeClaudeProjectSlug = (projectRoot: string): string =>
  projectRoot.replace(/[^A-Za-z0-9]/gu, "-");

const HEALTH_LIMITS = {
  memory_index: [4_096, 2_500, 100, 70],
  instructions: [12_288, 6_144, 300, 160],
  rules: [6_144, 3_072, 150, 80],
  memory_topic: [16_384, 8_192, Infinity, Infinity],
} as const;

function classifyHealth(
  kind: C.OrchestrationV2ContextFileEntry["kind"],
  bytes: number,
  lines: number,
) {
  const [bB, wB, bL, wL] = HEALTH_LIMITS[kind];
  const avg = lines > 0 ? bytes / lines : bytes;
  if (bytes > bB || lines > bL || (kind === "memory_index" && bytes > 2_048 && avg > 180))
    return "bloat" as const;
  if (bytes > wB || lines > wL || (kind === "memory_index" && bytes > 1_200 && avg > 150))
    return "warn" as const;
  return "ok" as const;
}

// Claude encodes workspace paths into slugged dirs; fall back to case-insensitive/trailing-dash match on Windows.
function resolveMemoryDir(claudeHome: string, projectRoot: string): string | null {
  const dir = join(claudeHome, "projects");
  const slug = encodeClaudeProjectSlug(projectRoot);
  const exact = join(dir, slug, "memory");
  if (NodeFS.existsSync(exact)) return exact;
  const norm = slug.replace(/-+$/u, "").toLowerCase();
  for (const d of NS.readDir(dir)) {
    const m = join(dir, d, "memory");
    if (d.replace(/-+$/u, "").toLowerCase() === norm && NodeFS.existsSync(m)) return m;
  }
  return null;
}

export function scanContextFiles(input: {
  readonly projectRoot: string | null;
  readonly fallbackProjectRoot?: string | null | undefined;
  readonly homeDir?: string | undefined;
  readonly claudeHome?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly geminiHome?: string | undefined;
}) {
  const { claudeHome, codexHome, geminiHome } = NS.resolveHomeDirs(input);
  const root = input.projectRoot;
  const listMd = (dir: string, limit?: number) =>
    NS.readDir(dir)
      .filter((n) => n.toLowerCase().endsWith(".md"))
      .toSorted()
      .slice(0, limit);
  const pushFile = (
    out: ScannedFile[],
    scope: "global" | "project",
    displayName: string,
    fullPath: string,
    kind: C.OrchestrationV2ContextFileEntry["kind"],
    alwaysInjected = true,
  ) => {
    const stat = NS.statSafe(fullPath);
    if (!stat?.isFile()) return;
    try {
      const bytes = nn(stat.size);
      const readLen = Math.min(bytes, 256 * 1024);
      const content = NS.readFileRangeSync(fullPath, 0, readLen);
      const lines = content ? content.split(/\r?\n/u).length : 0;
      const sampled = estimateTextTokens(content);
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content.slice(0, 1_000))?.[1];
      const trimmed = content.trim();
      out.push({
        entry: {
          scope,
          kind,
          displayName,
          path: fullPath,
          bytes,
          lines,
          estimatedTokens: nn(
            bytes > readLen && readLen > 0 ? sampled * (bytes / readLen) : sampled,
          ),
          // Rules with YAML frontmatter `paths:` are loaded on demand by Claude rather than always injected.
          alwaysInjected:
            kind === "rules" && Boolean(fm && /^\s*paths\s*:/mu.test(fm)) ? false : alwaysInjected,
          isUpstreamRepo:
            scope === "project" &&
            root !== null &&
            (displayName === "AGENTS.md" || displayName === "CLAUDE.md") &&
            ["CONTRIBUTING.md", "LICENSE", "CODE_OF_CONDUCT.md"].some((f) =>
              NodeFS.existsSync(join(root, f)),
            ) &&
            /CONTRIBUTING\.md|maintainers|Pull requests|open source|MIT license/iu.test(
              content.slice(0, 6_000),
            ),
          health: classifyHealth(kind, bytes, lines),
          updatedAt: DateTime.makeUnsafe(Math.round(stat.mtimeMs)),
        },
        mtimeMs: stat.mtimeMs,
        excerpt:
          trimmed.length <= 1_490
            ? trimmed
            : `${trimmed.slice(0, 1_100).trimEnd()}\n... [省略中间内容] ...\n${trimmed.slice(-350).trimStart()}`,
      });
    } catch {}
  };

  const globalScanned: ScannedFile[] = [];
  for (const [n, p, k] of [
    ["~/.claude/CLAUDE.md", join(claudeHome, "CLAUDE.md"), "instructions"],
    ["~/.codex/AGENTS.md", join(codexHome, "AGENTS.md"), "instructions"],
    ["~/.gemini/GEMINI.md", join(geminiHome, "GEMINI.md"), "instructions"],
    ["~/.claude/MEMORY.md", join(claudeHome, "MEMORY.md"), "memory_index"],
  ] as const) {
    pushFile(globalScanned, "global", n, p, k);
  }

  const [primary, topics]: [ScannedFile[], ScannedFile[]] = [[], []];
  if (root) {
    const rulesDir = join(root, ".claude", "rules");
    for (const n of ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"])
      pushFile(primary, "project", n, join(root, n), "instructions");
    for (const n of listMd(rulesDir, 20))
      pushFile(primary, "project", `.claude/rules/${n}`, join(rulesDir, n), "rules");
    const fb = input.fallbackProjectRoot;
    const memDir =
      resolveMemoryDir(claudeHome, root) ??
      (fb && fb !== root ? resolveMemoryDir(claudeHome, fb) : null);
    if (memDir) {
      for (const n of listMd(memDir)) {
        const isIdx = n.toUpperCase() === "MEMORY.MD";
        pushFile(
          isIdx ? primary : topics,
          "project",
          `memory/${n}`,
          join(memDir, n),
          isIdx ? "memory_index" : "memory_topic",
          isIdx,
        );
      }
    }
  }

  const sortedTopics = topics.toSorted((a, b) => b.entry.bytes - a.entry.bytes);
  const allScanned = [...globalScanned, ...primary, ...sortedTopics];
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
  const sum = <T>(xs: ReadonlyArray<T>, fn: (x: T) => number) => xs.reduce((a, x) => a + fn(x), 0);
  const topicBytes = sum(sortedTopics, (s) => s.entry.bytes);
  const globalFiles = globalScanned.map((s) => s.entry);
  const section: C.OrchestrationV2ContextFilesSection = {
    projectRoot: root,
    fingerprint,
    globalFiles,
    projectFiles: [
      ...primary.map((s) => s.entry),
      ...sortedTopics.filter((i, idx) => i.entry.health !== "ok" || idx < 6).map((s) => s.entry),
    ],
    globalTotalBytes: sum(globalFiles, (f) => f.bytes),
    globalInjectedTokens: sum(globalFiles, (f) => (f.alwaysInjected ? f.estimatedTokens : 0)),
    projectTotalBytes: sum(primary, (s) => s.entry.bytes) + topicBytes,
    projectInjectedTokens: sum(primary, (s) =>
      s.entry.alwaysInjected ? s.entry.estimatedTokens : 0,
    ),
    memoryTopicCount: sortedTopics.length,
    memoryTopicTotalBytes: topicBytes,
  };
  return { section, allScanned };
}

function readAuditCache(stateDir: string): Record<string, AuditCacheRecord> {
  try {
    const p = JSON.parse(NodeFS.readFileSync(join(stateDir, AUDIT_CACHE_FILE), "utf8")) as unknown;
    if (p && typeof p === "object" && !Array.isArray(p))
      return p as Record<string, AuditCacheRecord>;
  } catch {}
  return {};
}

export function resolveOrTriggerContextFilesAudit(input: {
  readonly stateDir: string;
  readonly scan: ScanContextFilesResult;
  readonly forceAudit?: boolean | undefined;
  readonly completer?: (args: {
    stateDir: string;
    system: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; model: string }>;
}): C.OrchestrationV2ContextFilesAudit {
  const { stateDir, scan, forceAudit = false } = input;
  const { fingerprint, projectRoot } = scan.section;
  const out = (
    status: C.OrchestrationV2ContextFilesAudit["status"],
    c: AuditCacheRecord | null,
    error: string | null = null,
  ): C.OrchestrationV2ContextFilesAudit => ({
    status,
    fingerprint,
    auditedFingerprint: c?.fingerprint ?? null,
    auditedAt: c ? DateTime.makeUnsafe(Date.parse(c.auditedAtIso) || Date.now()) : null,
    model: c?.model ?? null,
    globalSummary: c?.globalSummary ?? null,
    projectSummary: c?.projectSummary ?? null,
    suggestions: c?.suggestions ?? [],
    error,
  });

  if (scan.allScanned.length === 0 || fingerprint === "empty") return out("idle", null);
  const absRoot = projectRoot ? NodePath.resolve(projectRoot) : null;
  const key = !absRoot ? "__global__" : NodePath.sep === "\\" ? absRoot.toLowerCase() : absRoot;
  const cached = readAuditCache(stateDir)[key] ?? null;
  if (!forceAudit && cached?.fingerprint === fingerprint) return out("ready", cached);
  // Non-blocking audit cache: returns cached/running state immediately, deduplicates concurrent runs
  // per workspace+fingerprint, backs off 60s on failure, and atomically writes up to 64 cache entries.
  const flightKey = `${key}:${fingerprint}`;
  if (inFlightAudits.has(flightKey)) return out("running", cached);
  const err = recentErrors.get(key);
  if (!forceAudit && err?.fingerprint === fingerprint && Date.now() - err.failedAtMs < 60_000)
    return out("error", cached, err.message);

  const s = scan.section;
  const lines = [
    `项目根目录: ${s.projectRoot ?? "(无)"}`,
    `全局常驻估算: ${s.globalInjectedTokens} tok (${s.globalFiles.length} 个文件)`,
    `项目常驻估算: ${s.projectInjectedTokens} tok; 子记忆: ${s.memoryTopicCount} 个共 ${Math.round(s.memoryTopicTotalBytes / 1024)} KB`,
    "",
    "=== 文件清单与节选 ===",
  ];
  const score = (i: ScannedFile) =>
    (i.entry.health === "bloat" ? 100 : i.entry.health === "warn" ? 50 : 0) +
    (i.entry.alwaysInjected ? 20 : 0) +
    Math.min(19, Math.floor(i.entry.bytes / 2_048));
  let total = lines.join("\n").length;
  for (const item of [...scan.allScanned].toSorted((a, b) => score(b) - score(a))) {
    const e = item.entry;
    const hdr = `\n[${e.scope}] ${e.displayName} | kind=${e.kind} | ${e.bytes}B | ${e.lines}行 | ~${e.estimatedTokens}tok | alwaysInjected=${e.alwaysInjected} | health=${e.health} | isUpstreamRepo=${e.isUpstreamRepo}`;
    if (total + hdr.length > 12_000) break;
    lines.push(hdr);
    total += hdr.length;
    const rem = 12_000 - total - 20;
    if ((e.alwaysInjected || e.health !== "ok") && item.excerpt && rem > 200) {
      const snip = item.excerpt.length > rem ? `${item.excerpt.slice(0, rem)}...` : item.excerpt;
      lines.push(snip);
      total += snip.length + 1;
    }
  }
  const completer =
    input.completer ??
    (async ({ stateDir: dir, system, prompt: p, timeoutMs }) => {
      const r = await completeAuxText(dir, {
        profile: "decision",
        system,
        messages: [{ role: "user", content: p }],
        maxTokens: 900,
        policyOverride: { totalTimeoutMs: timeoutMs },
      });
      return { text: r.text, model: r.model };
    });
  const fail = (message: string): void => {
    recentErrors.set(key, { fingerprint, message, failedAtMs: Date.now() });
  };
  inFlightAudits.set(
    flightKey,
    (async () => {
      try {
        const res = await completer({
          stateDir,
          system: AUDIT_SYSTEM_PROMPT,
          prompt: lines.join("\n"),
          timeoutMs: 25_000,
        });
        const p = extractJsonObject(res.text);
        if (!p) return fail("辅助模型返回格式无法解析");
        const tr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
        const suggestions: C.OrchestrationV2ContextAuditSuggestion[] = [];
        for (const raw of Array.isArray(p.suggestions) ? p.suggestions : []) {
          if (suggestions.length >= 6) break;
          const it = asRec(raw);
          const [file, action, reason] = [tr(it?.file), tr(it?.action), tr(it?.reason)];
          if (!it || !file || !action || !reason) continue;
          const sav = tr(it.estimatedSavings);
          suggestions.push({
            scope: it.scope === "global" ? "global" : "project",
            severity:
              it.severity === "high" || it.severity === "warn" || it.severity === "info"
                ? it.severity
                : "info",
            file: file.slice(0, 120),
            action: action.slice(0, 60),
            reason: reason.slice(0, 140),
            estimatedSavings: sav && sav.toLowerCase() !== "null" ? sav.slice(0, 40) : null,
          });
        }
        const next = readAuditCache(stateDir);
        next[key] = {
          fingerprint,
          auditedAtIso: new Date().toISOString(),
          model: res.model,
          globalSummary: tr(p.globalSummary).slice(0, 140) || "未检测到需要处理的全局规则文件。",
          projectSummary: tr(p.projectSummary).slice(0, 160) || "项目规则与记忆文件状态正常。",
          suggestions,
        };
        const entries = Object.entries(next);
        const trimmed =
          entries.length > 64
            ? Object.fromEntries(
                entries
                  .toSorted(([, a], [, b]) => b.auditedAtIso.localeCompare(a.auditedAtIso))
                  .slice(0, 64),
              )
            : next;
        try {
          const file = join(stateDir, AUDIT_CACHE_FILE);
          NodeFS.mkdirSync(stateDir, { recursive: true });
          const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
          NodeFS.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), "utf8");
          NodeFS.renameSync(tmp, file);
        } catch {}
        recentErrors.delete(key);
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
      } finally {
        inFlightAudits.delete(flightKey);
      }
    })(),
  );
  return out("running", cached);
}

export const resetContextFilesAuditMemoryStateForTests = () => {
  inFlightAudits.clear();
  recentErrors.clear();
};

export const waitForPendingContextFilesAuditsForTests = async () => {
  await Promise.all(inFlightAudits.values());
};

export class ThreadContextDetailsQuery extends Context.Reference<{
  readonly getThreadContextDetails: (
    input: C.OrchestrationV2GetThreadContextDetailsInput,
  ) => Effect.Effect<C.OrchestrationV2GetThreadContextDetailsResult, DetailsErr>;
}>("t3/orchestration-v2/ThreadContextDetailsQuery", {
  defaultValue: () => ({
    getThreadContextDetails: ({ threadId }) =>
      Effect.fail(
        new DetailsErr({ threadId, cause: "ThreadContextDetailsQuery is not configured." }),
      ),
  }),
}) {}

export const layer = Layer.effect(
  ThreadContextDetailsQuery,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectService.ProjectService;
    return {
      getThreadContextDetails: Effect.fn("ThreadContextDetailsQuery.getThreadContextDetails")(
        function* (input) {
          const rec = yield* projections.getThreadRecords(
            input.threadId,
            ["providerThreads", "providerTurns", "messages", "turnItems"],
            {},
          );
          const active = rec.providerThreads.find(
            (pt) => pt.id === rec.thread.activeProviderThreadId,
          );
          const [driver, nativeId] = [
            active?.driver ?? null,
            active?.nativeThreadRef?.nativeId ?? null,
          ];
          const transcriptPath =
            driver && nativeId
              ? NS.resolveNativeCoreTranscriptPathSync({
                  driver,
                  nativeId,
                  stateDir: config.stateDir,
                })
              : null;
          const wsRoot =
            Option.getOrNull(
              yield* projects.getById(rec.thread.projectId).pipe(Effect.orElseSucceed(Option.none)),
            )?.workspaceRoot ?? null;
          // Scan worktree root first for local rule edits, falling back to repo root for Claude project memory.
          const scan = scanContextFiles({
            projectRoot: rec.thread.worktreePath ?? wsRoot,
            fallbackProjectRoot: wsRoot,
          });
          return {
            threadId: input.threadId,
            measuredAt: yield* DateTime.now,
            context: analyzeThreadContextBreakdown({
              driver,
              model: rec.thread.modelSelection.model,
              activeProviderThreadId: rec.thread.activeProviderThreadId,
              transcriptPath,
              ...rec,
            }),
            files: scan.section,
            audit: resolveOrTriggerContextFilesAudit({
              stateDir: config.stateDir,
              scan,
              forceAudit: input.forceAudit,
            }),
          };
        },
        (effect, { threadId }) =>
          effect.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("failed to read thread context details", { threadId, cause }),
            ),
            Effect.mapError((cause) => new DetailsErr({ threadId, cause })),
          ),
      ),
    };
  }),
);
