// oxlint-disable effecttsgo/node-builtin-import -- Uses sync FS/path for local transcript and context-file fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProviderDriverKind } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  encodeClaudeProjectSlug,
  resetContextFilesAuditMemoryStateForTests,
  resolveOrTriggerContextFilesAudit,
  scanContextFiles,
  waitForPendingContextFilesAuditsForTests,
} from "../ContextFilesAuditService.ts";
import { analyzeThreadContextBreakdown, estimateTextTokens } from "../ThreadContextBreakdown.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetContextFilesAuditMemoryStateForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows.
    }
  }
});

describe("ThreadContextBreakdown", () => {
  it("parses Antigravity transcript_full.jsonl with tool attribution and growth deltas", () => {
    const dir = makeTempDir("t3-ctx-agy-");
    const tf = NodePath.join(dir, "transcript_full.jsonl");
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "Please inspect the server websocket handler.",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        input_tokens: 1_200,
        cache_read_tokens: 22_800,
        output_tokens: 300,
        thinking: "Let me locate ws.ts using rg first. ".repeat(40),
        tool_calls: [
          { name: "run_command", args: { CommandLine: "rg -n getThreadSessionMetrics" } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        content: "apps/server/src/ws.ts:2190: getThreadSessionMetrics\n".repeat(30),
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        input_tokens: 1_100,
        cache_read_tokens: 26_500,
        output_tokens: 200,
        thinking: "Now read ws.ts lines 2180-2210.",
        tool_calls: [
          { name: "read_file", args: { Path: "apps/server/src/ws.ts", StartLine: 2180 } },
        ],
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        content: "const handler = () => true;\n".repeat(120),
      }),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        input_tokens: 700,
        cache_read_tokens: 29_500,
        output_tokens: 150,
        content: "Done inspecting ws.ts.",
      }),
    ];
    NodeFS.writeFileSync(tf, `${lines.join("\n")}\n`, "utf8");

    const result = analyzeThreadContextBreakdown({
      driver: ProviderDriverKind.make("antigravity"),
      model: "gemini-4-neon",
      activeProviderThreadId: null,
      transcriptPath: tf,
      providerTurns: [],
      messages: [],
      turnItems: [],
    });

    expect(result.source).toBe("antigravity");
    expect(result.usedTokens).toBe(30_200);
    expect(result.cacheHitPct).toBe(98);
    expect(result.stepCount).toBe(3);
    expect(result.avgDeltaPerStep).toBe(3_100);
    expect(result.recentGrowth.map((g) => g.deltaTokens)).toEqual([0, 3_600, 2_600]);
    expect(result.segments.some((s) => s.key === "base_overhead" && s.tokens > 0)).toBe(true);
    expect(result.segments.some((s) => s.key === "tool_outputs" && s.tokens > 0)).toBe(true);
    expect(result.segments.some((s) => s.key === "reasoning" && s.tokens > 0)).toBe(true);
    expect(result.topTools.map((t) => t.toolName)).toContain("read_file");
    expect(result.topTools.map((t) => t.toolName)).toContain("run_command");
  });

  it("parses Claude transcript and resets active segment on compact_boundary", () => {
    const dir = makeTempDir("t3-ctx-claude-");
    const tf = NodePath.join(dir, "session.jsonl");
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Old pre-compact text ".repeat(300) }],
          usage: {
            input_tokens: 500,
            cache_read_input_tokens: 90_000,
            cache_creation_input_tokens: 0,
          },
        },
      }),
      JSON.stringify({ type: "system", subtype: "compact_boundary" }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Continue after compact" },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }],
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 19_000,
            cache_creation_input_tokens: 500,
          },
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "file body\n".repeat(80) }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "All good." }],
          usage: {
            input_tokens: 800,
            cache_read_input_tokens: 21_200,
            cache_creation_input_tokens: 0,
          },
        },
      }),
    ];
    NodeFS.writeFileSync(tf, `${lines.join("\n")}\n`, "utf8");

    const result = analyzeThreadContextBreakdown({
      driver: ProviderDriverKind.make("claudeAgent"),
      model: "claude-opus",
      activeProviderThreadId: null,
      transcriptPath: tf,
      providerTurns: [],
      messages: [],
      turnItems: [],
    });

    expect(result.source).toBe("claudeAgent");
    expect(result.usedTokens).toBe(22_000);
    expect(result.stepCount).toBe(2);
    expect(result.avgDeltaPerStep).toBe(1_500);
    expect(result.topTools[0]?.toolName).toBe("Read");
  });

  it("estimates mixed CJK and ASCII tokens sensibly", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("hello world")).toBeGreaterThan(0);
    expect(estimateTextTokens("这是一个用于测试中文 token 估算的句子")).toBeGreaterThan(10);
  });
});

describe("ContextFilesAuditService", () => {
  it("scans global and project context files separately and triggers 58597 only when files change", async () => {
    const root = makeTempDir("t3-ctx-audit-");
    const homeDir = NodePath.join(root, "home");
    const stateDir = NodePath.join(root, "state");
    const projectRoot = NodePath.join(root, "repo");
    const claudeHome = NodePath.join(homeDir, ".claude");
    const codexHome = NodePath.join(homeDir, ".codex");
    const slug = encodeClaudeProjectSlug(projectRoot);
    const memoryDir = NodePath.join(claudeHome, "projects", slug, "memory");

    NodeFS.mkdirSync(memoryDir, { recursive: true });
    NodeFS.mkdirSync(codexHome, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(projectRoot, ".claude", "rules"), { recursive: true });

    NodeFS.writeFileSync(NodePath.join(claudeHome, "CLAUDE.md"), "# Global Claude\nShort rule.\n");
    NodeFS.writeFileSync(NodePath.join(codexHome, "AGENTS.md"), "# Global Codex\nShort rule.\n");
    NodeFS.writeFileSync(NodePath.join(projectRoot, "LICENSE"), "MIT\n");
    NodeFS.writeFileSync(
      NodePath.join(projectRoot, "AGENTS.md"),
      `# Upstream OSS\nSee CONTRIBUTING.md for maintainers.\n${"Rule line.\n".repeat(400)}`,
    );
    NodeFS.writeFileSync(
      NodePath.join(projectRoot, ".claude", "rules", "style.md"),
      "# Style\nKeep functions small.\n",
    );
    // Bloated MEMORY.md with long prose lines (>180B/line and >4KB)
    const memoryIndexPath = NodePath.join(memoryDir, "MEMORY.md");
    NodeFS.writeFileSync(
      memoryIndexPath,
      Array.from(
        { length: 12 },
        (_, idx) => `- Item ${idx}: ${"详细背景说明与长段落描述".repeat(20)}`,
      ).join("\n"),
    );
    NodeFS.writeFileSync(NodePath.join(memoryDir, "huge-topic.md"), "history\n".repeat(3_000));

    const scan1 = scanContextFiles({
      projectRoot,
      homeDir,
      claudeHome,
      codexHome,
      geminiHome: NodePath.join(homeDir, ".gemini"),
    });

    expect(scan1.section.globalFiles.map((f) => f.displayName)).toEqual([
      "~/.claude/CLAUDE.md",
      "~/.codex/AGENTS.md",
    ]);
    const agentsEntry = scan1.section.projectFiles.find((f) => f.displayName === "AGENTS.md");
    expect(agentsEntry?.isUpstreamRepo).toBe(true);
    const memIndexEntry = scan1.section.projectFiles.find(
      (f) => f.displayName === "memory/MEMORY.md",
    );
    expect(memIndexEntry?.health).toBe("bloat");
    expect(scan1.section.memoryTopicCount).toBe(1);

    let callCount = 0;
    let resolveCompleter!: () => void;
    const completerPromise = new Promise<void>((resolve) => {
      resolveCompleter = resolve;
    });
    const completer = async () => {
      callCount += 1;
      const result = {
        model: "deepseek-v4.1-flash-1017",
        text: JSON.stringify({
          globalSummary: "全局规则精炼，无明显膨胀。",
          projectSummary: "MEMORY.md 塞入长段落且存在超大子记忆，建议整理。",
          suggestions: [
            {
              scope: "project",
              severity: "high",
              file: "memory/MEMORY.md",
              action: "压回单行索引",
              reason: "每行过长导致每轮常驻注入偏高",
              estimatedSavings: "约省 2.0K tok",
            },
          ],
        }),
      };
      resolveCompleter();
      return result;
    };

    // 1. First open triggers background audit
    const audit1 = resolveOrTriggerContextFilesAudit({
      stateDir,
      scan: scan1,
      completer,
    });
    expect(audit1.status).toBe("running");

    await completerPromise;
    await waitForPendingContextFilesAuditsForTests();

    // 2. Subsequent open with unchanged files hits disk cache immediately (no extra LLM call)
    const audit2 = resolveOrTriggerContextFilesAudit({
      stateDir,
      scan: scan1,
      completer,
    });
    expect(audit2.status).toBe("ready");
    expect(audit2.globalSummary).toContain("全局规则精炼");
    expect(audit2.suggestions).toHaveLength(1);
    expect(callCount).toBe(1);

    // 3. Modify MEMORY.md -> fingerprint changes -> automatically triggers fresh audit while preserving previous summary
    NodeFS.writeFileSync(memoryIndexPath, "# Memory Index\n- [topic](huge-topic.md): brief note\n");
    const scan2 = scanContextFiles({
      projectRoot,
      homeDir,
      claudeHome,
      codexHome,
      geminiHome: NodePath.join(homeDir, ".gemini"),
    });
    expect(scan2.section.fingerprint).not.toBe(scan1.section.fingerprint);

    let resolveSecond!: () => void;
    const secondDone = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });
    const audit3 = resolveOrTriggerContextFilesAudit({
      stateDir,
      scan: scan2,
      completer: async () => {
        callCount += 1;
        const result = {
          model: "deepseek-v4.1-flash-1017",
          text: JSON.stringify({
            globalSummary: "全局规则正常。",
            projectSummary: "MEMORY.md 已精炼，仅剩超大子记忆。",
            suggestions: [],
          }),
        };
        resolveSecond();
        return result;
      },
    });
    expect(audit3.status).toBe("running");
    expect(audit3.globalSummary).toContain("全局规则精炼");
    await secondDone;
    await waitForPendingContextFilesAuditsForTests();

    const audit4 = resolveOrTriggerContextFilesAudit({
      stateDir,
      scan: scan2,
      completer,
    });
    expect(audit4.status).toBe("ready");
    expect(audit4.projectSummary).toContain("MEMORY.md 已精炼");
    expect(callCount).toBe(2);
  });
});
