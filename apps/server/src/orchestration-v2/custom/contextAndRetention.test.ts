// oxlint-disable effecttsgo/node-builtin-import -- Temp dir and JSONL fixtures for context/rollover/audit tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as PF from "../../../testkit/PersistenceFixtures.ts";
import { DEFAULT_CONTEXT_POLICY } from "../../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CheckpointService from "../CheckpointService.ts";
import { contextBoundaryOrdinal } from "../contextBoundary.ts";
import * as CG from "../ContextGuardianService.ts";
import * as Rollover from "../ContextRolloverService.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as Details from "../ThreadContextDetailsQuery.ts";
import * as Retention from "../ThreadRetentionService.ts";
import * as Metrics from "../ThreadSessionMetricsQuery.ts";

type PT = C.OrchestrationV2ProviderThread;
type Run = C.OrchestrationV2Run;
type Item = C.OrchestrationV2TurnItem;
type Utc = DateTime.Utc;

const tid = C.ThreadId.make;
const rid = C.RunId.make;
const mid = C.MessageId.make;
const nid = C.NodeId.make;
const ptid = C.ProviderThreadId.make;
const pid = C.ProviderInstanceId.make;
const drv = C.ProviderDriverKind.make;
const S = Layer.succeed;
const join = NodePath.join;
const NOW_MS = Date.parse("2026-12-03T12:00:00.000Z");
const at = (ms = 0) => DateTime.makeUnsafe(NOW_MS + ms);
const NOW = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
const ts = (hhmm: string) => DateTime.makeUnsafe(`2026-12-05T${hhmm}:00.000Z`);
const CLAUDE_INST = pid("claudeAgent");
const CLAUDE = drv("claudeAgent");
const AGY = drv("antigravity");
const PLAN_TID = tid("thread:retention-test");
const runIds = (...nums: number[]) => nums.map((n) => rid(`run:${n}`));

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = NodeFS.mkdtempSync(join(NodeOS.tmpdir(), prefix));
  const rm = () => {
    try {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    } catch {}
  };
  try {
    const out = fn(dir);
    return out instanceof Promise ? (out.finally(rm) as T) : (rm(), out);
  } catch (err) {
    rm();
    throw err;
  }
}

const writeJsonl = (file: string, rows: ReadonlyArray<unknown>) =>
  NodeFS.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

function mkItem<T extends Item["type"]>(
  id: string,
  threadId: C.ThreadId,
  now: Utc,
  type: T,
  ex: Record<string, unknown>,
) {
  const {
    toolName: _t,
    input: _i,
    output: _o,
    ...base
  } = PF.makeDynamicToolItem(threadId, C.TurnItemId.make(id), now);
  return {
    ...base,
    type,
    ...(type === "user_message"
      ? { inputIntent: "turn_start", createdBy: "user", creationSource: "web", attachments: [] }
      : {}),
    ...ex,
  } as unknown as Extract<Item, { readonly type: T }>;
}

const cAsst = (content: unknown, inp: number, cache: number, create = 0) => ({
  type: "assistant",
  message: {
    role: "assistant",
    content,
    usage: {
      input_tokens: inp,
      cache_read_input_tokens: cache,
      cache_creation_input_tokens: create,
    },
  },
});
const cUser = (content: unknown) => ({ type: "user", message: { role: "user", content } });
const analyze = (d: string, model: string, transcriptPath: string) =>
  Details.analyzeThreadContextBreakdown({
    driver: drv(d),
    model,
    activeProviderThreadId: null,
    transcriptPath,
    providerTurns: [],
    messages: [],
    turnItems: [],
  });

afterEach(() => Details.resetContextFilesAuditMemoryStateForTests());

describe("ThreadContextBreakdown & ContextFilesAuditService", () => {
  it("parses Antigravity transcript_full.jsonl with tool attribution and growth deltas", () =>
    withTempDir("t3-ctx-agy-", (dir) => {
      const tf = join(dir, "transcript_full.jsonl");
      const plan = (i: number, inp: number, cache: number, out: number, ex: object) => ({
        step_index: i,
        type: "PLANNER_RESPONSE",
        input_tokens: inp,
        cache_read_tokens: cache,
        output_tokens: out,
        ...ex,
      });
      writeJsonl(tf, [
        { step_index: 0, type: "USER_INPUT", content: "Inspect ws handler." },
        plan(1, 1_200, 22_800, 300, {
          thinking: "Locate ws.ts using rg first. ".repeat(40),
          tool_calls: [{ name: "run_command", args: { CommandLine: "rg -n metrics" } }],
        }),
        { step_index: 2, type: "GENERIC", content: "ws.ts:2190: metrics\n".repeat(30) },
        plan(3, 1_100, 26_500, 200, {
          thinking: "Read ws.ts lines 2180-2210.",
          tool_calls: [{ name: "read_file", args: { Path: "ws.ts", StartLine: 2180 } }],
        }),
        { step_index: 4, type: "GENERIC", content: "const handler = () => true;\n".repeat(120) },
        plan(5, 700, 29_500, 150, { content: "Done inspecting ws.ts." }),
      ]);
      const r = analyze("antigravity", "gemini-4-neon", tf);
      expect(r).toMatchObject({
        source: "antigravity",
        usedTokens: 30_200,
        cacheHitPct: 98,
        stepCount: 3,
        avgDeltaPerStep: 3_100,
      });
      expect(r.recentGrowth.map((g) => g.deltaTokens)).toEqual([0, 3_600, 2_600]);
      for (const k of ["base_overhead", "tool_outputs", "reasoning"] as const)
        expect(r.segments.some((s) => s.key === k && s.tokens > 0)).toBe(true);
      expect(r.topTools.map((t) => t.toolName)).toEqual(
        expect.arrayContaining(["read_file", "run_command"]),
      );
    }));

  it("parses Claude transcript and resets active segment on compact_boundary", () =>
    withTempDir("t3-ctx-claude-", (dir) => {
      const tf = join(dir, "session.jsonl");
      writeJsonl(tf, [
        cAsst([{ type: "text", text: "Old pre-compact text ".repeat(300) }], 500, 90_000),
        { type: "system", subtype: "compact_boundary" },
        cUser("Continue after compact"),
        cAsst(
          [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }],
          1_000,
          19_000,
          500,
        ),
        cUser([{ type: "tool_result", tool_use_id: "t1", content: "file body\n".repeat(80) }]),
        cAsst([{ type: "text", text: "All good." }], 800, 21_200),
      ]);
      const r = analyze("claudeAgent", "claude-opus", tf);
      expect(r).toMatchObject({
        source: "claudeAgent",
        usedTokens: 22_000,
        stepCount: 2,
        avgDeltaPerStep: 1_500,
      });
      expect(r.topTools[0]?.toolName).toBe("Read");
    }));

  it("estimates mixed CJK and ASCII tokens sensibly", () => {
    expect(Details.estimateTextTokens("")).toBe(0);
    expect(Details.estimateTextTokens("hello world")).toBeGreaterThan(0);
    expect(Details.estimateTextTokens("这是一个用于测试中文 token 估算的句子")).toBeGreaterThan(10);
  });

  it("scans global and project context files separately and triggers 58597 only when files change", () =>
    withTempDir("t3-ctx-audit-", async (root) => {
      const w = (rel: string, body: string) => {
        const fp = join(root, rel);
        NodeFS.mkdirSync(NodePath.dirname(fp), { recursive: true });
        NodeFS.writeFileSync(fp, body);
      };
      const [homeDir, stateDir, projectRoot] = [join(root, "h"), join(root, "s"), join(root, "r")];
      const memRel = `h/.claude/projects/${Details.encodeClaudeProjectSlug(projectRoot)}/memory`;
      const longMem = Array.from(
        { length: 12 },
        (_, i) => `- Item ${i}: ${"详细背景说明与长段落描述".repeat(20)}`,
      ).join("\n");
      for (const [rel, body] of [
        ["h/.claude/CLAUDE.md", "# Global Claude\nShort rule.\n"],
        ["h/.codex/AGENTS.md", "# Global Codex\nShort rule.\n"],
        ["r/LICENSE", "MIT\n"],
        [
          "r/AGENTS.md",
          `# Upstream OSS\nSee CONTRIBUTING.md for maintainers.\n${"Rule line.\n".repeat(400)}`,
        ],
        ["r/.claude/rules/style.md", "# Style\nSmall fns.\n"],
        [`${memRel}/MEMORY.md`, longMem],
        [`${memRel}/huge-topic.md`, "history\n".repeat(3_000)],
      ] as const)
        w(rel, body);

      const opts = {
        projectRoot,
        homeDir,
        claudeHome: join(homeDir, ".claude"),
        codexHome: join(homeDir, ".codex"),
        geminiHome: join(homeDir, ".gemini"),
      };
      const scan1 = Details.scanContextFiles(opts);
      const pFile = (n: string) => scan1.section.projectFiles.find((f) => f.displayName === n);
      expect(scan1.section.globalFiles.map((f) => f.displayName)).toEqual([
        "~/.claude/CLAUDE.md",
        "~/.codex/AGENTS.md",
      ]);
      expect(pFile("AGENTS.md")?.isUpstreamRepo).toBe(true);
      expect(pFile("memory/MEMORY.md")?.health).toBe("bloat");
      expect(scan1.section.memoryTopicCount).toBe(1);

      let calls = 0;
      const comp =
        (globalSummary: string, projectSummary: string, suggestions: unknown[]) => async () => ({
          model: "deepseek-v4.1-flash-1017",
          text: (++calls, JSON.stringify({ globalSummary, projectSummary, suggestions })),
        });
      const sug = {
        scope: "project",
        severity: "high",
        file: "memory/MEMORY.md",
        action: "压回单行索引",
        reason: "每行过长导致每轮常驻注入偏高",
        estimatedSavings: "约省 2.0K tok",
      };
      const c1 = comp(
        "全局规则精炼，无明显膨胀。",
        "MEMORY.md 塞入长段落且存在超大子记忆，建议整理。",
        [sug],
      );
      const audit = (scan: Details.ScanContextFilesResult, completer = c1) =>
        Details.resolveOrTriggerContextFilesAudit({ stateDir, scan, completer });

      expect(audit(scan1).status).toBe("running");
      await Details.waitForPendingContextFilesAuditsForTests();
      const a2 = audit(scan1);
      expect(a2).toMatchObject({
        status: "ready",
        globalSummary: expect.stringContaining("全局规则精炼"),
      });
      expect(a2.suggestions).toHaveLength(1);
      expect(calls).toBe(1);

      w(`${memRel}/MEMORY.md`, "# Memory Index\n- [topic](huge-topic.md): brief note\n");
      const scan2 = Details.scanContextFiles(opts);
      expect(scan2.section.fingerprint).not.toBe(scan1.section.fingerprint);
      const c2 = comp("全局规则正常。", "MEMORY.md 已精炼，仅剩超大子记忆。", []);
      expect(audit(scan2, c2)).toMatchObject({
        status: "running",
        globalSummary: expect.stringContaining("全局规则精炼"),
      });
      await Details.waitForPendingContextFilesAuditsForTests();
      expect(audit(scan2)).toMatchObject({
        status: "ready",
        projectSummary: expect.stringContaining("MEMORY.md 已精炼"),
      });
      expect(calls).toBe(2);
    }));
});

function runGuardian(
  evId: string,
  usedTokens: number,
  images = 0,
  evaluate?: CG.ContextGuardianEvaluateFn,
) {
  const [tId, rId, mId, nId, ptId, inst] = [
    tid("t-cg"),
    rid("r-cg"),
    mid("m-cg"),
    nid("n-cg"),
    ptid("pt-agy"),
    pid("antigravity"),
  ];
  const common = {
    providerInstanceId: inst,
    modelSelection: { instanceId: inst, model: "test-model" },
  };
  const tNow = at();
  const thread = PF.makeThread(tId, tNow, { ...common, activeProviderThreadId: ptId });
  const run = PF.makeRun(tId, rId, tNow, {
    ...common,
    providerThreadId: ptId,
    userMessageId: mId,
    rootNodeId: nId,
  });
  const attachments = Array.from({ length: images }, (_, i) => ({
    type: "image" as const,
    id: `a${i}`,
    name: `i${i}.png`,
    mimeType: "image/png",
    sizeBytes: 250_000,
  }));
  const data = {
    ...ProjectionStore.emptyProjection(PF.threadCreatedEvent("ev:cg:init", thread)),
    runs: [run],
    messages: [
      PF.makeMessage(tId, mId, at(-10_000), {
        runId: rId,
        nodeId: nId,
        role: "user",
        text: "check screenshots",
        attachments,
      }),
    ],
    providerThreads: [
      PF.makeProviderThread(tId, ptId, tNow, {
        ownerNodeId: nId,
        driver: AGY,
        providerInstanceId: inst,
        contextUsage: { usedTokens },
      }),
    ],
    updatedAt: tNow,
  };
  return Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const out: Array<{ text: string; idleCompaction?: string | undefined }> = [];
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span(o) {
        const s = new Tracer.NativeSpan(o);
        const end = s.end.bind(s);
        s.end = (...a) => (
          end(...a),
          s.name === "ContextGuardianService.guardThreadAfterRun" &&
            Deferred.doneUnsafe(done, Effect.void)
        );
        return s;
      },
    });
    const deps = Layer.mergeAll(
      S(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.make({
          id: C.EventId.make(evId),
          type: "run.updated",
          threadId: tId,
          runId: rId,
          occurredAt: tNow,
          payload: run,
        }),
        dispatch: (c: C.OrchestrationV2Command) =>
          Effect.sync(
            () => (
              c.type === "message.dispatch" &&
                out.push({ text: c.text, idleCompaction: c.idleCompaction }),
              { sequence: 1, storedEvents: [] }
            ),
          ),
        updateProviderThreadContextTelemetry: () => Effect.void,
      } as never),
      S(ProjectionStore.ProjectionStoreV2, {
        getThreadRecords: () => Effect.succeed(data),
      } as never),
      S(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed({
          ...C.DEFAULT_SERVER_SETTINGS,
          providerInstances: { [inst]: { driver: AGY, enabled: true } },
        }),
      } as never),
      S(ServerConfig.ServerConfig, { stateDir: NodeOS.tmpdir() } as never),
    );
    yield* Effect.gen(function* () {
      yield* (yield* CG.make({
        readPolicy: () => DEFAULT_CONTEXT_POLICY,
        ...(evaluate ? { evaluate } : {}),
      })).start();
      yield* Deferred.await(done);
    }).pipe(Effect.provide(deps), Effect.withTracer(tracer));
    return out;
  });
}

describe("ActiveImageTracker & ContextGuardianService", () => {
  it("tracks active images incrementally and resets on compact_boundary", () =>
    withTempDir("t3-img-scan-", (dir) => {
      const p = join(dir, "sess-1.jsonl");
      const img = (timestamp: string, media_type: string, data: string) => ({
        type: "user",
        timestamp,
        message: { content: [{ type: "image", source: { type: "base64", media_type, data } }] },
      });
      const compact = { type: "system", subtype: "compact_boundary" };
      writeJsonl(p, [
        img("2026-12-03T10:00:00Z", "image/png", "A".repeat(400)),
        compact,
        img("2026-12-03T11:00:00Z", "image/webp", "A".repeat(400)),
      ]);
      expect(CG.scanClaudeSessionImages("sess-1", p)).toMatchObject({ count: 1, bytes: 300 });
      NodeFS.appendFileSync(
        p,
        `${JSON.stringify(img("2026-12-03T11:05:00Z", "image/jpeg", "B".repeat(800)))}\n`,
      );
      expect(CG.scanClaudeSessionImages("sess-1", p)).toMatchObject({ count: 2, bytes: 900 });
      NodeFS.appendFileSync(p, `${JSON.stringify(compact)}\n`);
      expect(CG.scanClaudeSessionImages("sess-1", p)).toMatchObject({ count: 0, bytes: 0 });
    }));

  it("excludes pre-compaction and pre-rollover images on a fresh providerThread", () => {
    const pt = (o: number) =>
      ptid(
        `provider-thread:provider:claudeAgent:native-thread:pending%3Arun%3Athread%3At1%3Aordinal%3A${o}`,
      );
    const [oldPt, newPt, oldRun, newRun] = [pt(1), pt(10), rid("run-old"), rid("run-new")];
    const imgMsg = (id: string, runId: C.RunId, sizeBytes: number, min: number) =>
      PF.makeMessage(tid("t-1"), mid(id), at(-min * 60_000), {
        runId,
        role: "user",
        text: id,
        attachments: [
          { type: "image", id: `att-${id}`, name: `${id}.png`, mimeType: "image/png", sizeBytes },
        ],
      });
    const [oldMsg, newMsg] = [
      imgMsg("m-old", oldRun, 1_500_000, 120),
      imgMsg("m-new", newRun, 250_000, 5),
    ];
    const compact = mkItem("ti-c", tid("t-1"), at(-30 * 60_000), "compaction", {
      driver: CLAUDE,
      providerThreadId: oldPt,
    });
    const inspect = CG.inspectActiveThreadImages;
    expect(
      inspect({
        providerThread: { id: newPt, driver: CLAUDE },
        messages: [oldMsg],
        turnItems: [compact],
        runs: [{ id: oldRun, providerThreadId: oldPt }],
      }),
    ).toMatchObject({ count: 0, bytes: 0 });
    expect(
      inspect({
        providerThread: { id: newPt, driver: AGY },
        messages: [oldMsg, newMsg],
        turnItems: [],
        runs: [
          { id: oldRun, providerThreadId: oldPt },
          { id: newRun, providerThreadId: newPt },
        ],
      }),
    ).toMatchObject({ count: 1, bytes: 250_000 });
  });

  it.effect("auto-compacts antigravity threads at unified 300K hard ceiling", () =>
    Effect.gen(function* () {
      expect(yield* runGuardian("ev-1", 305_000)).toEqual([
        { text: "/compact", idleCompaction: undefined },
      ]);
    }),
  );

  it.effect(
    "immediately evaluates super-heavy images without idle wait and auto-compacts when obsolete",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const out = yield* runGuardian("ev-2", 120_000, 26, async () => {
          calls += 1;
          return {
            stageCompleted: true,
            imagesObsolete: true,
            decision: "auto_compact",
            confidence: 0.92,
            reason: "历史调试截图均属上一阶段",
            model: "deepseek-v4.1-flash-1017",
          };
        });
        expect(calls).toBe(1);
        expect(out).toEqual([{ text: "/compact", idleCompaction: undefined }]);
      }),
  );
});

describe("ContextRolloverSummary", () => {
  it("extracts the latest verbatim isCompactSummary entry from a Claude JSONL", () =>
    withTempDir("t3-rollover-", (dir) => {
      const p = join(dir, "session-1.jsonl");
      const bound = (uuid: string) => ({ type: "system", subtype: "compact_boundary", uuid });
      const sum = (parentUuid: string, content: unknown) => ({
        type: "user",
        isCompactSummary: true,
        parentUuid,
        message: { content },
      });
      writeJsonl(p, [
        bound("b1"),
        sum("b1", "Older compaction summary"),
        bound("b2"),
        sum("b2", [
          { type: "text", text: "Latest verbatim summary paragraph 1." },
          { type: "text", text: "Paragraph 2 with file paths." },
        ]),
        cUser("Regular prompt after compact"),
      ]);
      assert.equal(
        Rollover.extractClaudeNativeSummaryFromFile(p),
        "Latest verbatim summary paragraph 1.\nParagraph 2 with file paths.",
      );
    }));

  it("extracts the latest CHECKPOINT entry from Antigravity transcript_full.jsonl and strips stale log paths", () =>
    withTempDir("t3-rollover-", (dir) => {
      const p = join(dir, "transcript_full.jsonl");
      writeJsonl(p, [
        { type: "CHECKPOINT", step_index: 100, content: "# Older summary\nOld body" },
        {
          type: "CHECKPOINT",
          step_index: 441,
          content:
            "# Resuming from a compaction\n\n## Progress\n- Finished step A\n\n# Conversation Logs\n- `<appDataDir>/brain/abc/.system_generated/logs/transcript.jsonl`",
        },
      ]);
      assert.equal(
        Rollover.extractAntigravityNativeSummaryFromFile(p),
        "# Resuming from a compaction\n\n## Progress\n- Finished step A",
      );
    }));

  it("resolves verbatim summaries in priority order and returns null for opaque Codex cores", () =>
    withTempDir("t3-rollover-", (dir) => {
      const [codex, natId] = [drv("codex"), "da26ef36-f576-4ac2-8ef0-a8a303624cc6"];
      const logs = join(
        dir,
        "providers",
        "antigravity",
        "p1",
        "antigravity-acp",
        "brain",
        natId,
        ".system_generated",
        "logs",
      );
      NodeFS.mkdirSync(logs, { recursive: true });
      writeJsonl(join(logs, "transcript_full.jsonl"), [
        { type: "CHECKPOINT", content: "Antigravity verbatim checkpoint summary" },
      ]);
      const mkCore = (id: string, driver: C.ProviderDriverKind, nativeId: string) => ({
        id: ptid(id),
        driver,
        nativeThreadRef: { driver, nativeId, strength: "strong" as const },
      });
      const agyCore = mkCore("pt:agy:1", AGY, natId);
      const res = (pt: typeof agyCore, turnItems: ReadonlyArray<Item> = []) =>
        Rollover.resolveNativeCompactionSummary({ providerThread: pt, turnItems, stateDir: dir });
      assert.deepEqual(res(agyCore), {
        summary: "Antigravity verbatim checkpoint summary",
        source: "antigravity_transcript",
      });
      const item = mkItem("ti:c:1", tid("t:1"), NOW, "compaction", {
        driver: AGY,
        summary: "Direct turn item summary",
        runId: rid("run:1"),
        providerThreadId: agyCore.id,
        ordinal: 10,
      });
      assert.deepEqual(res(agyCore, [item]), {
        summary: "Direct turn item summary",
        source: "turn_item",
      });
      assert.isNull(res(mkCore("pt:codex:1", codex, "01a18158-a39b-7a21-bb50-5860c834d8bf")));
      const prompt = Rollover.buildRolloverAnchorPrompt("Key state summary");
      for (const s of ["<context_rollover_handoff>", "Key state summary", "Do NOT call tools"])
        assert.include(prompt, s);
    }));
});

function turn(
  ord: number,
  coreId: string,
  o: {
    text?: string;
    intent?: "turn_start" | "queued_turn" | "steer" | "promoted_queued_to_steer";
    agent?: boolean;
    rk?: "summary_request" | "anchor";
    fresh?: boolean;
    status?: Run["status"];
    compact?: boolean;
  } = {},
) {
  const [rId, mId, nId, ptId] = [
    rid(`run:${ord}`),
    mid(`msg:${ord}`),
    nid(`node:${ord}`),
    ptid(coreId),
  ];
  const who = o.agent ? { createdBy: "agent" as const, creationSource: "server" as const } : {};
  const ext = {
    ...(o.rk ? { rolloverKind: o.rk } : {}),
    ...(o.fresh ? { freshContext: true } : {}),
  };
  const text = o.text ?? `User message ${ord}`;
  return {
    run: PF.makeRun(PLAN_TID, rId, NOW, {
      ordinal: ord,
      providerThreadId: ptId,
      userMessageId: mId,
      rootNodeId: nId,
      ...(o.status ? { status: o.status } : {}),
      checkpointId: C.CheckpointId.make(`ckpt:${ord}`),
      ...ext,
    }),
    message: PF.makeMessage(PLAN_TID, mId, NOW, {
      runId: rId,
      nodeId: nId,
      role: "user",
      text,
      ...who,
      ...(o.rk ? { rolloverKind: o.rk } : {}),
    }),
    items: [
      mkItem(`ti:u:${ord}`, PLAN_TID, NOW, "user_message", {
        messageId: mId,
        text,
        runId: rId,
        nodeId: nId,
        providerThreadId: ptId,
        ordinal: ord * 10,
        inputIntent: o.intent ?? "turn_start",
        ...who,
        ...ext,
      }),
      ...(o.compact
        ? [
            mkItem(`ti:c:${ord}`, PLAN_TID, NOW, "compaction", {
              driver: CLAUDE,
              runId: rId,
              providerThreadId: ptId,
              ordinal: ord * 10 + 1,
            }),
          ]
        : []),
    ] as Item[],
  };
}
const anchor = (ord: number, coreId: string, status?: Run["status"]) =>
  turn(ord, coreId, { agent: true, rk: "anchor", fresh: true, ...(status ? { status } : {}) });
const core = (
  id: string,
  driver: C.ProviderDriverKind,
  firstRunOrdinal: number,
  lastRunOrdinal: number,
) =>
  PF.makeProviderThread(PLAN_TID, ptid(id), NOW, {
    driver,
    providerInstanceId: CLAUDE_INST,
    nativeThreadRef: { driver, nativeId: `native-${id}`, strength: "strong" },
    firstRunOrdinal,
    lastRunOrdinal,
  });
const pack = (ts_: ReadonlyArray<ReturnType<typeof turn>>) => ({
  runs: ts_.map((t) => t.run),
  messages: ts_.map((t) => t.message),
  turnItems: ts_.flatMap((t) => t.items),
  checkpoints: [] as ReadonlyArray<C.OrchestrationV2Checkpoint>,
});
const runPlan = (
  active: PT,
  canRb: boolean,
  providerThreads: ReadonlyArray<PT>,
  ts_: ReadonlyArray<ReturnType<typeof turn>>,
) =>
  Retention.planThreadRetention({
    activeProviderThreadId: active.id,
    activeProviderSupportsRollback: canRb,
    policy: DEFAULT_CONTEXT_POLICY.rollover,
    providerThreads,
    ...pack(ts_),
  });

describe("ThreadRetentionPlanner", () => {
  it("counts only formal rollbackable user turns, excluding steers, /compact, rollover plumbing, and rolled-back runs", () => {
    const ts_ = [
      turn(1, "core-1"),
      turn(2, "core-1", { intent: "steer" }),
      turn(3, "core-1", { text: "/compact", compact: true }),
      turn(4, "core-1", { agent: true, rk: "summary_request" }),
      anchor(5, "core-2"),
      turn(6, "core-2", { intent: "queued_turn" }),
      turn(7, "core-2", { status: "rolled_back" }),
      turn(8, "core-2", { intent: "promoted_queued_to_steer" }),
    ];
    expect(Retention.listFormalRollbackableUserRuns(pack(ts_)).map((r) => r.ordinal)).toEqual([
      6, 1,
    ]);
  });

  it("protects retired core while any of the last 5 formal turns live on it, then retires it once 5 new formal turns complete on the new core", () => {
    const base = [
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((o) => turn(o, "core-1", { compact: o === 6 })),
      anchor(9, "core-2"),
      turn(10, "core-2"),
    ];
    const [c1, c2, c2b] = [
      core("core-1", CLAUDE, 1, 8),
      core("core-2", CLAUDE, 9, 10),
      core("core-2", CLAUDE, 9, 14),
    ];
    const planA = runPlan(c2, true, [c1, c2], base);
    expect(planA).toMatchObject({
      hotFormalRunIds: runIds(10, 8, 7, 6, 5),
      retiredCoresToDeleteNative: [],
      runIdsToPruneWorkItems: runIds(1, 2, 3, 4),
    });
    expect(planA.protectedProviderThreadIds.has(c1.id)).toBe(true);
    const planB = runPlan(
      c2b,
      true,
      [c1, c2b],
      [...base, ...[11, 12, 13, 14].map((o) => turn(o, "core-2"))],
    );
    expect(planB.protectedProviderThreadIds.has(c1.id)).toBe(false);
    expect(planB.retiredCoresToDeleteNative.map((c) => c.id)).toEqual([c1.id]);
    expect(planB.runIdsToPruneWorkItems).toContain(rid("run:8"));
    expect(planB.runIdsToPruneWorkItems).not.toContain(rid("run:10"));
  });

  it("retires Antigravity native cores and prunes retired-core work items immediately once the new core completes its first run", () => {
    const [a1, a2] = [core("agy-1", AGY, 1, 1), core("agy-2", AGY, 2, 5)];
    const plan = runPlan(
      a2,
      false,
      [a1, a2],
      [
        turn(1, "agy-1", { compact: true }),
        anchor(2, "agy-2"),
        turn(3, "agy-2"),
        turn(4, "agy-2", { compact: true }),
        turn(5, "agy-2"),
      ],
    );
    expect(plan).toMatchObject({
      hotFormalRunIds: [],
      hotZoneMinOrdinal: null,
      runIdsToPruneWorkItems: runIds(1, 2, 3),
    });
    expect(plan.retiredCoresToDeleteNative.map((c) => c.id)).toEqual([a1.id]);
  });

  it("never deletes a retired core whose nativeId is still used by the active core and deduplicates nativeIds", () => {
    const [shared, dupA] = [core("agy-1", AGY, 1, 1), core("agy-2", AGY, 2, 2)];
    const active = { ...core("agy-3", AGY, 3, 3), nativeThreadRef: shared.nativeThreadRef };
    const dupB = { ...core("agy-2-dup", AGY, 2, 2), nativeThreadRef: dupA.nativeThreadRef };
    expect(
      runPlan(
        active,
        false,
        [shared, dupA, dupB, active],
        [1, 2, 3].map((o) => turn(o, `agy-${o}`)),
      ).retiredCoresToDeleteNative.map((c) => c.id),
    ).toEqual([dupA.id]);
  });

  it("ignores rolled-back compactions and rolled-back or failed rollover anchors in boundary calculations", () => {
    const [t1, t2] = [
      turn(1, "core-1", { compact: true }),
      turn(2, "core-1", { compact: true, status: "rolled_back" }),
    ];
    const [rb, fail] = [anchor(3, "core-2", "rolled_back"), anchor(4, "core-3", "failed")];
    expect(
      Retention.countCoreCompactions({
        providerThreadId: ptid("core-1"),
        runs: [t1.run, t2.run],
        turnItems: [...t1.items, ...t2.items],
      }),
    ).toBe(1);
    expect(
      contextBoundaryOrdinal({
        runs: [t1.run, rb.run, fail.run],
        turnItems: [...t1.items, ...rb.items, ...fail.items],
      }),
    ).toBe(0);
    expect(Retention.prunableWorkItemTypes(true)).not.toContain("proposed_plan");
    expect(Retention.prunableWorkItemTypes(false)).toContain("proposed_plan");
  });
});

const { layerStores, layerEventSink } = PF.makePersistenceLayers();
const sharedDeps = Layer.mergeAll(
  layerStores,
  S(ServerConfig.ServerConfig, { stateDir: "/tmp/t3-retention-metrics-test" } as never),
  S(Orchestrator.OrchestratorV2, {} as never),
  S(CheckpointService.CheckpointServiceV2, {} as never),
  S(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
    get: () =>
      Effect.succeed({
        getCapabilities: () =>
          Effect.succeed({
            checkpointing: { providerCanRollbackConversation: true },
            threads: { canRollbackThread: true },
          }),
      }),
  } as never),
);
const sqlLayer = Layer.mergeAll(
  layerStores,
  layerEventSink,
  Retention.layer.pipe(Layer.provide(sharedDeps)),
  Metrics.layer.pipe(Layer.provide(sharedDeps)),
);
const resultJsonCodec = Schema.toCodecJson(C.OrchestrationV2GetThreadSessionMetricsResult);

function makeKit(tId: C.ThreadId, d: string, model: string, pfx: string) {
  const [inst, driver] = [pid(d), drv(d)];
  const base = { providerInstanceId: inst, modelSelection: { instanceId: inst, model } };
  let seq = 0;
  const ev = () => `${pfx}:${++seq}`;
  return {
    ev,
    created: (t: Utc, ac: string | null = null) =>
      PF.threadCreatedEvent(
        ev(),
        PF.makeThread(tId, t, { ...base, activeProviderThreadId: ac ? ptid(ac) : null }),
      ),
    core: (id: string, nativeId: string, t: Utc, ex?: Partial<PT>) =>
      PF.providerThreadUpdatedEvent(
        ev(),
        PF.makeProviderThread(tId, ptid(id), t, {
          driver,
          providerInstanceId: inst,
          nativeThreadRef: { driver, nativeId, strength: "strong" },
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          ...ex,
        }),
        t,
      ),
    run: (
      id: string,
      ordinal: number,
      pt: string,
      m: string,
      root: string,
      t: Utc,
      ex?: Partial<Run>,
    ) =>
      PF.runEvent(
        ev(),
        "run.created",
        PF.makeRun(tId, rid(id), t, {
          ...base,
          ordinal,
          providerThreadId: ptid(pt),
          userMessageId: mid(m),
          rootNodeId: nid(root),
          ...ex,
        }),
      ),
    msg: (id: string, r: string, n: string, role: "user" | "assistant", text: string, t: Utc) =>
      PF.messageUpdatedEvent(
        ev(),
        PF.makeMessage(tId, mid(id), t, { runId: rid(r), nodeId: nid(n), role, text }),
      ),
    item: <T extends Item["type"]>(id: string, t: Utc, type: T, ex: Record<string, unknown>) =>
      PF.turnItemUpdatedEvent(ev(), mkItem(id, tId, t, type, ex)),
  };
}

function twoCoreEvents(
  k: ReturnType<typeof makeKit>,
  tag: string,
  t0: Utc,
  t1: Utc,
  freed: number,
  run2Extra?: Partial<Run>,
) {
  const id = (s: string) => `${tag}:${s}`;
  return [
    k.created(t0, id("pt:2")),
    k.core(id("pt:1"), `nat-${tag}-1`, t0, {
      status: "archived",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      pendingRollover: false,
      nativeHistoryPrunedAt: t1,
      freedNativeBytes: freed,
      updatedAt: t1,
    }),
    k.core(id("pt:2"), `nat-${tag}-2`, t1, {
      firstRunOrdinal: 2,
      lastRunOrdinal: 2,
      pendingRollover: false,
    }),
    k.run(id("run:1"), 1, id("pt:1"), id("msg:u1"), id("node:1"), t0),
    k.run(id("run:2"), 2, id("pt:2"), id("msg:u2"), id("node:2"), t1, run2Extra),
    k.msg(id("msg:u1"), id("run:1"), id("node:1"), "user", `First ${tag} prompt`, t0),
    k.msg(id("msg:u2"), id("run:2"), id("node:2"), "user", `Second ${tag} prompt`, t1),
  ];
}

const runMetrics = (tId: C.ThreadId, events: ReadonlyArray<C.OrchestrationV2DomainEvent>) =>
  Effect.gen(function* () {
    yield* (yield* EventSink.EventSinkV2).write({ events });
    return yield* (yield* Metrics.ThreadSessionMetricsQuery).getThreadSessionMetrics({
      threadId: tId,
    });
  });

it.layer(sqlLayer)("ThreadRetentionService & ThreadSessionMetricsQuery", (it) => {
  it.effect(
    "prunes archived tool/reasoning work items and orphan leaf nodes while preserving Q&A, FTS search, and trigger counts",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const retention = yield* Retention.ThreadRetentionService;
        const sql = yield* SqlClient.SqlClient;
        const tId = tid("thread:prune-sql");
        const k = makeKit(tId, "claudeAgent", "claude-opus-4-6", "p");
        const [q, a] = [
          "Find the quantum_flux_widget bug",
          "Fixed the quantum_flux_widget bug cleanly.",
        ];
        const mkNode = (id: string, kind: "root_turn" | "tool_call", par: string | null = null) =>
          PF.nodeUpdatedEvent(
            k.ev(),
            PF.makeNode(tId, nid(id), NOW, {
              runId: rid("run:1"),
              parentNodeId: par ? nid(par) : null,
              rootNodeId: nid("n:root"),
              kind,
              status: "completed",
              countsForRun: kind === "root_turn",
              providerThreadId: ptid("pt:1"),
            }),
          );
        const rows: ReadonlyArray<
          [string, Item["type"], Record<string, unknown>, string?, string?]
        > = [
          ["ti:user:1", "user_message", { messageId: mid("msg:u:1"), text: q }],
          [
            "ti:tool:1",
            "dynamic_tool",
            {
              toolName: "read_file",
              input: { path: "big.ts" },
              output: { body: "x".repeat(4000) },
            },
            "n:tool",
            "Read big file",
          ],
          [
            "ti:cmd:1",
            "command_execution",
            { input: "vp test", output: "verbose log output", exitCode: 0 },
            "n:tool",
            "Run tests",
          ],
          [
            "ti:reason:1",
            "reasoning",
            { text: "Long internal chain of thought...", streaming: false },
          ],
          [
            "ti:assistant:1",
            "assistant_message",
            { messageId: mid("msg:a:1"), text: a, streaming: false },
          ],
          ["ti:compact:1", "compaction", { driver: CLAUDE }],
        ];
        yield* sink.write({
          events: [
            k.created(NOW),
            k.run("run:1", 1, "pt:1", "msg:u:1", "n:root", NOW),
            mkNode("n:root", "root_turn"),
            mkNode("n:tool", "tool_call", "n:root"),
            k.msg("msg:u:1", "run:1", "n:root", "user", q, NOW),
            k.msg("msg:a:1", "run:1", "n:root", "assistant", a, NOW),
            ...rows.map(([id, type, ex, n, title], i) =>
              k.item(id, NOW, type, {
                runId: rid("run:1"),
                nodeId: nid(n ?? "n:root"),
                providerThreadId: ptid("pt:1"),
                ordinal: i + 1,
                title: title ?? null,
                ...ex,
              }),
            ),
          ],
        });
        const fiber = yield* retention.streamPrunedItems.pipe(Stream.runHead, Effect.forkChild);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(
          yield* retention.pruneArchivedWorkItems({
            threadId: tId,
            runIds: [rid("run:1")],
            keepPlanItems: true,
          }),
          { deletedItemCount: 3, deletedNodeCount: 1 },
        );
        const ev = Option.getOrThrow(yield* Fiber.join(fiber));
        assert.strictEqual(ev.threadId, tId);
        assert.deepStrictEqual(ev.itemIds.toSorted(), ["ti:cmd:1", "ti:reason:1", "ti:tool:1"]);
        const after = yield* projections.getThreadRecords(
          tId,
          ["turnItems", "messages", "nodes", "runs"],
          {},
        );
        assert.deepStrictEqual(after.turnItems.map((i) => i.type).toSorted(), [
          "assistant_message",
          "compaction",
          "user_message",
        ]);
        assert.strictEqual(after.messages.length, 2);
        assert.strictEqual(after.runs.length, 1);
        assert.deepStrictEqual(
          after.nodes.map((n) => n.id),
          [nid("n:root")],
        );
        const cnt = yield* sql<{
          item_count: number;
        }>`SELECT item_count FROM orchestration_v2_projection_thread_item_counts WHERE thread_id = ${tId}`;
        assert.strictEqual(cnt[0]?.item_count, 3);
        const fts = yield* sql<{
          rowid: number;
        }>`SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'quantum_flux_widget'`;
        assert.isTrue(fts.length >= 1);
      }),
  );

  it.effect(
    "computes SQLite Q&A vs work-item breakdown, core statuses, and RPC JSON round-trip",
    () =>
      Effect.gen(function* () {
        const [t0, t1] = [ts("10:00"), ts("10:05")];
        const tId = tid("thread:metrics-sql");
        const k = makeKit(tId, "claudeAgent", "claude-opus-4-6", "m1");
        const b2 = {
          runId: rid("m:run:2"),
          nodeId: nid("m:node:2"),
          providerThreadId: ptid("m:pt:2"),
        };
        const m = yield* runMetrics(tId, [
          ...twoCoreEvents(k, "m", t0, t1, 4096, { freshContext: true }),
          k.core("m:pt:sh1", "nat-m-1", t0, { status: "archived" }),
          k.core("m:pt:sh2", "nat-m-2", t1, { status: "archived" }),
          k.msg("m:msg:a1", "m:run:1", "m:node:1", "assistant", "First answer", t0),
          k.msg("m:msg:a2", "m:run:2", "m:node:2", "assistant", "Second answer", t1),
          k.item("ti:m:u2", t1, "user_message", {
            messageId: mid("m:msg:u2"),
            text: "Second m prompt",
            ...b2,
            ordinal: 1,
          }),
          k.item("ti:m:c2", t1, "command_execution", {
            input: "vp test",
            output: "all passed",
            exitCode: 0,
            ...b2,
            ordinal: 2,
            title: "Run tests",
          }),
          k.item("ti:m:r2", t1, "reasoning", {
            text: "Checking query columns",
            streaming: false,
            ...b2,
            ordinal: 3,
          }),
        ]);
        assert.include(m, { threadId: tId, activeProviderSupportsRollback: true });
        assert.strictEqual(m.cores.length, 2);
        assert.include(m.cores[0]!, {
          providerThreadId: ptid("m:pt:2"),
          status: "active",
          coreIndex: 2,
        });
        assert.include(m.cores[1]!, {
          providerThreadId: ptid("m:pt:1"),
          status: "pruned",
          freedNativeBytes: 4096,
        });
        assert.include(m.totals, {
          activeCoreCount: 1,
          prunedCoreCount: 1,
          freedNativeBytes: 4096,
        });
        assert.include(m.sqlite, { qaRunCount: 2, workItemCount: 2, prunedRunCount: 1 });
        assert.isAbove(m.sqlite.qaBytes, 0);
        assert.isAbove(m.sqlite.workItemBytes, 0);
        assert.strictEqual(m.sqlite.totalBytes, m.sqlite.qaBytes + m.sqlite.workItemBytes);
        const dec = yield* Schema.decodeEffect(resultJsonCodec)(
          yield* Schema.encodeEffect(resultJsonCodec)(m),
        );
        assert.strictEqual(dec.threadId, tId);
        assert.strictEqual(dec.cores.length, 2);
      }),
  );

  it.effect(
    "omits hot rollback anchors and counts retired-core pruned runs for non-rollbackable Antigravity threads",
    () =>
      Effect.gen(function* () {
        const tId = tid("thread:metrics-agy");
        const m = yield* runMetrics(
          tId,
          twoCoreEvents(
            makeKit(tId, "antigravity", "gemini-4-neon", "m2"),
            "a",
            ts("10:15"),
            ts("10:20"),
            8192,
          ),
        );
        assert.include(m, { activeProviderSupportsRollback: false });
        assert.strictEqual(m.hotZoneTurns.length, 0);
        assert.strictEqual(m.cores.length, 2);
        assert.strictEqual(m.sqlite.prunedRunCount, 1);
      }),
  );

  it.effect(
    "preserves activeProviderThreadId and rollover metadata across retired-core pruning and adapter updates in SQLite",
    () =>
      Effect.gen(function* () {
        const [t0, t1] = [ts("10:30"), ts("10:35")];
        const tId = tid("thread:metrics-preserve");
        const k = makeKit(tId, "claudeAgent", "claude-opus-4-6", "m3");
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            k.created(t0, "pt:p:2"),
            k.core("pt:p:2", "pres-2", t0, {
              firstRunOrdinal: 2,
              lastRunOrdinal: 2,
              pendingRollover: true,
            }),
            k.core("pt:p:1", "pres-1", t1, {
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              nativeHistoryPrunedAt: t1,
              freedNativeBytes: 2048,
              createdAt: t0,
            }),
            k.core("pt:p:2", "pres-2", t1, {
              status: "active",
              firstRunOrdinal: 2,
              lastRunOrdinal: 3,
              createdAt: t0,
            }),
          ],
        });
        const rec = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
          tId,
          ["providerThreads"],
          {},
        );
        assert.strictEqual(rec.thread.activeProviderThreadId, ptid("pt:p:2"));
        assert.strictEqual(
          rec.providerThreads.find((pt) => pt.id === ptid("pt:p:2"))?.pendingRollover,
          true,
        );
      }),
  );

  it.effect("returns zeroed metrics for a newly created thread with no runs or cores", () =>
    Effect.gen(function* () {
      const tId = tid("thread:metrics-empty");
      const m = yield* runMetrics(tId, [
        makeKit(tId, "claudeAgent", "claude-opus-4-6", "m4").created(ts("10:10")),
      ]);
      assert.strictEqual(m.cores.length, 0);
      assert.strictEqual(m.hotZoneTurns.length, 0);
      assert.include(m.sqlite, { totalBytes: 0, workItemCount: 0 });
      assert.strictEqual(m.totals.totalBytes, 0);
    }),
  );
});
