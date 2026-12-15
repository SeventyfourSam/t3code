// oxlint-disable effecttsgo/node-builtin-import -- Exercises SQLite recovery and local mock HTTP translation server in tests.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  ThreadRetentionService,
  type ThreadRetentionPrunedItemsEvent,
} from "../orchestration-v2/ThreadRetentionService.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Translation from "./ThreadTranslation.ts";
import * as Tr from "./translate.ts";
import { TranslationStore, type TranslationJob } from "./TranslationStore.ts";

const sub = (
  db: TranslationStore,
  id: string,
  at: number,
  tr = true,
  req = "{}",
  src = `中文 ${id}`,
  cmd = id,
) => db.enqueue("thread", id, src, cmd, req, tr, at);
const obs = (db: TranslationStore, id: string, at: number, orig: string, tr = true, t = "thread") =>
  db.observe(t, id, orig, at, tr);
const work = (db: TranslationStore, j: TranslationJob, text: string | null, at: number) =>
  expect([db.setWorking(j), db.finish(j, text, at)]).toEqual([true, true]);
const send = (db: TranslationStore, j: TranslationJob) => {
  expect(db.takeForDelivery(j)).toBe(true);
  db.settleDelivery(j, true);
};
const withDb = <T>(path: string, fn: (db: TranslationStore) => T): T => {
  const db = new TranslationStore(path);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const withFile = <T>(fn: (file: string) => T): T => {
  using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-translation-"));
  return fn(NodePath.join(dir.path, "translations.sqlite3"));
};
const execSql = (file: string, sql: string) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
};
const ssePayload = (text: string, stop = "end_turn", done = true) =>
  [
    { type: "content_block_delta", delta: { type: "text_delta", text } },
    { type: "message_delta", delta: { stop_reason: stop } },
    ...(done ? [{ type: "message_stop" }] : []),
  ]
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .join("");
const applyPairs = (s: string, pairs: ReadonlyArray<readonly [string, string]>) =>
  pairs.reduce(
    (acc, [a, b]) =>
      acc.replace(
        a.replace("&", "&amp;"),
        b.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
      ),
    s,
  );

describe("translation queue", () => {
  it("purges rewound sources, translated edits and summaries without reviving an active job", () =>
    withDb(":memory:", (db) => {
      for (let at = 1; at <= 24; at++) obs(db, String(at), at, `answer ${at}`);
      db.checkpoint("thread");
      const edit = sub(db, "edit", 25, true, '{"targetId":"24"}', "original edit");
      expect(db.setWorking(edit)).toBe(true);
      expect(
        db
          .removeHistory("thread", ["24"])
          .map((j) => j.id)
          .sort(),
      ).toEqual(["24", "edit", "~memory:24"]);
      expect([db.finish(edit, "late", 30), db.get("thread", "23") !== undefined]).toEqual([
        false,
        true,
      ]);
      db.setEnabled("thread", false);
      db.removeHistory("thread");
      expect([db.threadIds(), db.enabled("thread")]).toEqual([[], true]);
    }));

  it("keeps pre-upgrade jobs and mixed-provider memory out of Claude history", () =>
    withFile((file) => {
      const prompt = withDb(file, (b) => {
        for (let at = 1; at <= 24; at++) obs(b, String(at), at, "Old provider", false);
        b.checkpoint("thread");
        return sub(b, "old-prompt", 30);
      });
      execSql(file, "ALTER TABLE translation_jobs DROP COLUMN claude_scope");
      withDb(file, (db) => {
        expect([
          db.context(prompt, 8),
          db.memoryBefore(prompt, true),
          db.entries("thread", ["1"]),
          db.next(false),
          db.next(true)?.id,
        ]).toEqual([[], undefined, [], undefined, "old-prompt"]);
        obs(db, "1", 1, "Verified Claude response");
        expect([db.next(false)?.id, db.context(prompt, 8).map((r) => r.original)]).toEqual([
          "1",
          ["Verified Claude response"],
        ]);
      });
    }));

  it("keeps a failing send ahead of later messages and cancels a response that arrives late", () =>
    withDb(":memory:", (db) => {
      const first = sub(db, "first", 100);
      sub(db, "second", 200, false);
      expect([
        db.next(true)?.id,
        db.setWorking(first),
        db.next(true),
        db.finish(first, null, 400),
      ]).toEqual(["first", true, undefined, true]);
      const retry = db.next(true)!;
      expect(retry).toMatchObject({ id: "first", status: "retrying", retry_at: 1400, attempts: 1 });
      expect([
        db.setWorking(retry),
        db.cancel("thread", "first"),
        db.finish(retry, "late response", 1401),
        db.next(true)?.id,
        db.byCommand("first")?.status,
      ]).toEqual([true, true, false, "second", "cancelled"]);
    }));

  it("automatically retries a previously failed Claude reply across restarts until a translation succeeds", () =>
    withFile((file) => {
      withDb(file, (init) => obs(init, "reply", 100, "Result"));
      execSql(file, "UPDATE translation_jobs SET status='failed', attempts=4");
      withDb(file, (db) => {
        let job = db.next(false)!;
        expect(job.status).toBe("retrying");
        for (const now of [200, 1200, 2200]) {
          work(db, job, null, now);
          db.setEnabled("thread", false);
          expect(db.next(false)).toBeUndefined();
          db.setEnabled("thread", true);
          job = db.next(false)!;
          expect(job.retry_at).toBe(now + 1000);
        }
        work(db, job, "结果", job.retry_at);
        expect(db.next(false)).toBeUndefined();
        expect(db.get("thread", "reply")).toMatchObject({
          text: "结果",
          attempts: 7,
          status: "ready",
          retry_at: 0,
        });
      });
    }));

  it("prioritizes newest assistant messages over turn-items and clears legacy queued thinking jobs on startup", () =>
    withFile((file) => {
      const rows = [
        ["turn-item:provider:claudeAgent:native-item:msg_1%3Athinking%3A0", "Old thinking block"],
        ["turn-item:provider:claudeAgent:native-item:msg_2%3Aplan%3A0", "Proposed plan"],
        ["message:provider:claudeAgent:native-item:msg_3%3Atext%3A0", "Older reply"],
        ["message:provider:claudeAgent:native-item:msg_4%3Atext%3A0", "Latest reply"],
      ] as const;
      withDb(file, (init) => rows.forEach(([id, text], i) => obs(init, id, (i + 1) * 100, text)));
      withDb(file, (db) => {
        expect(db.get("thread", rows[0][0])?.status).toBe("ready");
        for (const [expId, text, at] of [
          [rows[3][0], "最新回复", 500],
          [rows[2][0], "旧回复", 501],
        ] as const) {
          const next = db.next(false)!;
          expect(next.id).toBe(expId);
          work(db, next, text, at);
        }
        expect(db.next(false)?.id).toBe(rows[1][0]);
      });
    }));

  it("replays the same admitted command across restart and keeps the translation for history", () =>
    withFile((file) => {
      withDb(file, (db) => expect(db.setWorking(sub(db, "prompt", 100))).toBe(true));
      withDb(file, (db) => {
        const rec = db.next(true)!;
        expect(rec).toMatchObject({ id: "prompt", status: "queued" });
        work(db, rec, "English prompt", 200);
        expect([db.takeForDelivery(db.next(true)!), db.cancel("thread", "prompt")]).toEqual([
          true,
          false,
        ]);
      });
      withDb(file, (db) => {
        const replay = db.next(true)!;
        expect(replay).toMatchObject({ text: "English prompt", command: "prompt" });
        send(db, replay);
        expect(db.next(true)).toBeUndefined();
        expect(db.entries("thread", ["prompt"])).toEqual([
          expect.objectContaining({
            status: "ready",
            delivery: "sent",
            original: "中文 prompt",
            text: "English prompt",
          }),
        ]);
      });
    }));

  it("uses only earlier context in the same thread and checkpoints every 24 messages", () =>
    withDb(":memory:", (db) => {
      for (let i = 1; i <= 24; i++)
        obs(db, `assistant-${i}`, i * 10, `Assistant message ${i}`, false);
      obs(db, "other-assistant", 15, "Other thread", false, "other");
      const pending = sub(db, "pending", 115);
      db.checkpoint("thread");
      const mem = db.next(false)!;
      expect([mem.role, db.context(mem, 24).length]).toEqual(["memory", 24]);
      expect(db.context(pending, 8).map((r) => r.original)).toEqual(
        Array.from({ length: 8 }, (_, i) => `Assistant message ${i + 4}`),
      );
    }));

  it("shows the translated edit on the original message without changing its delivery receipt", () =>
    withDb(":memory:", (db) => {
      send(db, sub(db, "message", 100, false));
      work(
        db,
        sub(db, "edit", 200, true, '{"targetId":"message"}', "修改后的中文", "edit-command"),
        "Edited English",
        250,
      );
      expect(db.entries("thread", ["message"])[0]?.original).toBe("中文 message");
      send(db, db.next(true)!);
      expect(db.entries("thread", ["message"])).toEqual([
        expect.objectContaining({
          id: "message",
          original: "修改后的中文",
          text: "Edited English",
        }),
      ]);
      expect(db.byCommand("message")?.text).toBe("中文 message");
    }));

  it("removes pruned read-side items without deleting Q&A messages, outbound entries, or rolling memory", () =>
    withDb(":memory:", (db) => {
      for (let i = 1; i <= 24; i++)
        obs(db, i === 2 ? "ti:reason:1" : `msg:${i}`, i * 10, `English content ${i}`, false);
      db.checkpoint("thread");
      send(db, sub(db, "user-1", 300, false));
      expect(db.readIds("thread")).toContain("ti:reason:1");
      expect(db.readIds("thread")).not.toContain("user-1");
      expect(
        db.removeItems("thread", ["ti:reason:1", "user-1", "~memory:msg:24"]).map((r) => r.id),
      ).toEqual(["ti:reason:1"]);
      expect(db.get("thread", "ti:reason:1")).toBeUndefined();
      for (const keep of ["msg:1", "user-1", "~memory:msg:24"])
        expect(db.get("thread", keep)).toBeDefined();
    }));
});

describe("translation endpoint", () => {
  it("preserves code and link destinations and rejects missing protected text", () => {
    const src = Tr.maskTranslationSource(
      "修复 `src/index.ts`，[说明](https://example.test)\n\n```sh\npm --fix\n```",
    );
    expect(Tr.needsReadTranslation("已完成 `src/index.ts`")).toBe(false);
    expect(() => Tr.restoreTranslation(src, src.masked, "user")).toThrow("into English");
    expect(
      Tr.restoreTranslation(src, src.masked.replace("修复", "Fix").replace("说明", "details")),
    ).toBe("Fix `src/index.ts`，[details](https://example.test)\n\n```sh\npm --fix\n```");
    expect(() => Tr.restoreTranslation(src, "Fix the entry point")).toThrow("protected");
    const cmd = Tr.maskTranslationSource("/goal 修复测试");
    expect(Tr.restoreTranslation(cmd, cmd.masked.replace("修复测试", "Fix the tests"))).toBe(
      "/goal Fix the tests",
    );
    expect(() => Tr.restoreTranslation(cmd, `prefix ${cmd.masked}`)).toThrow("slash command");
  });

  it("stops bare URLs and local paths before CJK prose, full-width punctuation, and unmatched delimiters", () => {
    for (const [input, protectedText, masked] of [
      [
        "可以参考文档（https://aaronneal.online/docs/m4/），本地也有一份（D:\\projects\\M4）可以参考它多种材质的混合思路，以及如何使用噪声。",
        ["https://aaronneal.online/docs/m4/", "D:\\projects\\M4"],
        "可以参考文档（⟦T0⟧），本地也有一份（⟦T1⟧）可以参考它多种材质的混合思路，以及如何使用噪声。",
      ],
      [
        "See (https://en.wikipedia.org/wiki/Foo_(bar)), and (./src/app/(auth)/page.tsx).",
        ["https://en.wikipedia.org/wiki/Foo_(bar)", "./src/app/(auth)/page.tsx"],
        "See (⟦T0⟧), and (⟦T1⟧).",
      ],
      [
        "看下 /apps/server/src/index.ts的逻辑，或者苹果/香蕉",
        ["/apps/server/src/index.ts"],
        "看下 ⟦T0⟧的逻辑，或者苹果/香蕉",
      ],
    ] as const)
      expect(Tr.maskTranslationSource(input)).toEqual({ protectedText, masked });
  });

  it("recognizes a complete event stream and discards a truncated response", async () => {
    const mk = (stop: string, done: boolean) =>
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          const b = new TextEncoder().encode(ssePayload('{"text":"中文"}', stop, done));
          ctrl.enqueue(b.subarray(0, 90));
          ctrl.enqueue(b.subarray(90));
          ctrl.close();
        },
      });
    await expect(Tr.readTranslationEvents(mk("end_turn", true))).resolves.toBe('{"text":"中文"}');
    await expect(Tr.readTranslationEvents(mk("max_tokens", true))).rejects.toThrow("complete");
    await expect(Tr.readTranslationEvents(mk("end_turn", false))).rejects.toThrow("complete");
  });

  it("aborts stalled translation event streams on idle or thinking-only first-text timeout", async () => {
    const [c1, c2] = [new AbortController(), new AbortController()];
    await expect(
      Tr.readTranslationEvents(new ReadableStream({ start() {} }), {
        controller: c1,
        timeouts: { idleTimeoutMs: 60, firstTextTimeoutMs: 500, totalTimeoutMs: 1000 },
      }),
    ).rejects.toThrow(/stalled/i);
    expect(c1.signal.aborted).toBe(true);

    let timer: ReturnType<typeof setInterval> | undefined;
    const chunk = new TextEncoder().encode(
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "." } })}\n\n`,
    );
    const thinking = new ReadableStream<Uint8Array>({
      start(ctrl) {
        // oxlint-disable-next-line effecttsgo/global-timers -- Mock SSE emitter timer in unit test.
        timer = setInterval(() => {
          try {
            ctrl.enqueue(chunk);
          } catch {
            clearInterval(timer);
          }
        }, 20);
      },
      cancel: () => clearInterval(timer),
    });
    try {
      await expect(
        Tr.readTranslationEvents(thinking, {
          controller: c2,
          timeouts: { idleTimeoutMs: 500, firstTextTimeoutMs: 100, totalTimeoutMs: 1000 },
        }),
      ).rejects.toThrow(/no text/i);
      expect(c2.signal.aborted).toBe(true);
    } finally {
      clearInterval(timer);
    }
  });

  it("queues manual file translations even when thread translation is disabled, isolates context, re-queues on change, and cleans up with the thread", () =>
    withDb(":memory:", (db) => {
      db.setEnabled("thread", false);
      obs(db, "file:Docs/Terrain3D.md", 100, "# Terrain v1");
      expect(db.readIds("thread")).toEqual([]);
      expect(db.entries("thread", ["file:Docs/Terrain3D.md"])).toEqual([
        expect.objectContaining({
          id: "file:Docs/Terrain3D.md",
          status: "queued",
          original: "# Terrain v1",
        }),
      ]);
      const job = db.next(false);
      expect(job).toMatchObject({ id: "file:Docs/Terrain3D.md", status: "queued" });
      work(db, job!, "# 地形 v1", 101);
      expect([
        db.context(sub(db, "prompt", 200), 8),
        obs(db, "file:Docs/Terrain3D.md", 300, "# Terrain v2"),
      ]).toEqual([[], true]);
      expect(db.next(false)).toMatchObject({
        id: "file:Docs/Terrain3D.md",
        status: "queued",
        original: "# Terrain v2",
      });
      db.removeHistory("thread");
      expect(db.get("thread", "file:Docs/Terrain3D.md")).toBeUndefined();
    }));

  it("extracts and replaces only translatable SVG text nodes while preserving markup, styles, and entities", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">\n  <!-- Comment: Do not translate -->\n  <style>.label { font-family: sans-serif; }</style>\n  <title>Architecture Diagram</title>\n  <path d="M0 0 L100 100" data-note="a > b"/>\n  <text x="10" y="20">  Input &amp; Output  <tspan dy="16">100%</tspan><tspan dy="16">Render Loop</tspan></text>\n  <foreignObject x="0" y="50" width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><span>User Request</span></div></foreignObject>\n</svg>`;
    const spans = Tr.extractSvgTextSpans(svg);
    const pairs = [
      ["Architecture Diagram", "架构图"],
      ["Input & Output", "输入 & 输出 <主>"],
      ["Render Loop", "渲染循环"],
      ["User Request", "用户请求"],
    ] as const;
    expect(spans.map((s) => s.text)).toEqual(pairs.map(([k]) => k));
    expect(Tr.replaceSvgTextSpans(svg, spans, new Map(pairs))).toBe(applyPairs(svg, pairs));
  });

  it("extracts and replaces HTML text nodes while skipping scripts, styles, code, and base64 images", () => {
    const html = `<!doctype html>\n<html><head><meta charset="utf-8">\n<style>.row > .wide { color: red; }</style>\n<script>if (a < b && c > d) { console.log('Keep English'); }</script>\n</head><body>\n  <!-- HTML comment -->\n  <img src="data:image/png;base64,iVBORw0KGgo=">\n  <h2>Shore &amp; Collision</h2>\n  <p><b>Original.</b> Red = gameplay boundary in <code>Docs/Terrain3D.md</code>.</p>\n  <p>在 UE 5.8 中使用 Nanite</p>\n  <svg><path d="M0 0"/><text>Legend Label</text></svg>\n</body></html>`;
    const spans = Tr.extractHtmlTextSpans(html);
    const pairs = [
      ["Shore & Collision", "水岸与碰撞"],
      ["Original.", "原版。"],
      ["Red = gameplay boundary in", "红色 = 玩法边界，见"],
      ["Legend Label", "图例标签"],
    ] as const;
    expect(spans.map((s) => s.text)).toEqual(pairs.map(([k]) => k));
    expect(Tr.replaceSvgTextSpans(html, spans, new Map(pairs))).toBe(applyPairs(html, pairs));
  });
});

const makeShell = (id: C.ThreadId, inst = "claudeAgent") => ({
  id,
  deletedAt: null,
  modelSelection: { instanceId: C.ProviderInstanceId.make(inst), model: "claude-sonnet-4-5" },
  lineage: { relationshipToParent: null },
});
const makeRun = (
  id: C.RunId,
  shell: ReturnType<typeof makeShell>,
  status: string,
  extra?: Record<string, unknown>,
) => ({
  id,
  status,
  providerInstanceId: C.ProviderInstanceId.make("claudeAgent"),
  modelSelection: shell.modelSelection,
  ...extra,
});
const buildTr = (
  prefix = "t3-translation-",
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
  tm?: Partial<ThreadManagementService["Service"]>,
  retention?: ThreadRetentionService["Service"],
) => {
  const svc: Partial<ThreadManagementService["Service"]> = {
    streamDomainEvents: Stream.empty,
    getThreadShell: () => Effect.succeed(null),
    getThreadSnapshotWindow: (threadId: C.ThreadId) =>
      Effect.fail(new OrchestratorProjectionError({ threadId })),
    ...tm,
  };
  let l = Translation.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provide(ServerSettings.layerTest(settings)),
    Layer.provide(Layer.succeed(DocumentText, {} as DocumentText["Service"])),
    Layer.provide(Layer.succeed(ThreadLaunchService, {} as ThreadLaunchService["Service"])),
    Layer.provide(
      Layer.succeed(ThreadManagementService, svc as ThreadManagementService["Service"]),
    ),
    Layer.provide(NodeServices.layer),
  );
  if (retention) l = l.pipe(Layer.provide(Layer.succeed(ThreadRetentionService, retention)));
  return Layer.build(l).pipe(Effect.map((c) => Context.get(c, Translation.ThreadTranslation)));
};
const mockTm = (
  shell: ReturnType<typeof makeShell>,
  runs: unknown[],
  items: Array<{ id: C.TurnItemId }>,
  msgs: Array<{ id: C.MessageId }> = [],
  dispatched?: C.OrchestrationV2ServerCommand[],
): Partial<ThreadManagementService["Service"]> => ({
  getThreadShell: (id) => Effect.succeed(makeShell(id) as never),
  getMessagesById: (_id, ids) =>
    Effect.succeed(new Map(msgs.filter((m) => ids.includes(m.id)).map((m) => [m.id, m])) as never),
  getTurnItem: ({ itemId }) =>
    Effect.succeed({ item: items.find((i) => i.id === itemId) ?? null } as never),
  getThreadRecords: (_id, _f, o) =>
    Effect.succeed({
      thread: shell,
      runs: o?.runStatuses?.includes("rolled_back") ? [] : runs,
      nodes: [],
      runtimeRequests: [],
      turnItems: items,
      messages: msgs,
    } as never),
  ...(dispatched
    ? {
        dispatch: (c) => {
          dispatched.push(c);
          return Effect.succeed({
            sequence: dispatched.length,
            replayed: false,
            storedEvents: [],
          } as never);
        },
      }
    : {}),
});
const awaitFrame = (
  tr: Translation.ThreadTranslation["Service"],
  input: C.ThreadTranslationObserveInput,
  pred: (f: C.ThreadTranslationState) => boolean,
  op = true,
) => tr.observe(input, op).pipe(Stream.filter(pred), Stream.runHead);
const expectPending = (
  tr: Translation.ThreadTranslation["Service"],
  threadId: C.ThreadId,
  id: string,
) =>
  awaitFrame(tr, { threadId, messageIds: [], itemIds: [] }, (f) =>
    f.entries.some((e) => e.id === id && e.status === "retrying" && e.delivery === "pending"),
  ).pipe(Effect.tap((o) => Effect.sync(() => expect(Option.isSome(o)).toBe(true))));
const instCfg = (d: string) => ({
  driver: C.ProviderDriverKind.make(d),
  enabled: true,
  config: {},
});
const defaultSettings = {
  providerInstances: {
    [C.ProviderInstanceId.make("work-claude")]: instCfg("claudeAgent"),
    [C.ProviderInstanceId.make("work-agy")]: instCfg("antigravity"),
  },
};
const manualSend = (inst: string) =>
  ({
    type: "message.dispatch",
    threadId: C.ThreadId.make(inst),
    commandId: C.CommandId.make(inst),
    messageId: C.MessageId.make(inst),
    text: "保留原文",
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
    attachments: [],
    manualComposer: true,
    modelSelection: { instanceId: C.ProviderInstanceId.make(inst), model: "claude-sonnet-4-5" },
  }) as const;
const respondCmd = (
  threadId: C.ThreadId,
  cmd: string,
  requestId: C.RuntimeRequestId,
  extra: Record<string, unknown>,
) =>
  ({
    type: "runtime-request.respond",
    commandId: C.CommandId.make(cmd),
    threadId,
    requestId,
    ...extra,
  }) as never;

const startMockServer = (reply: (body: { targetLanguage: string; source: string }) => string) =>
  Effect.acquireRelease(
    Effect.callback<{ url: string; server: NodeHttp.Server }>((resume) => {
      const server = NodeHttp.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const content = (
            JSON.parse(raw) as { messages: [{ content: string | [{ text?: string }] }] }
          ).messages[0].content;
          const data = JSON.parse(
            typeof content === "string" ? content : (content[0]?.text ?? ""),
          ) as {
            targetLanguage: string;
            source: string;
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(ssePayload(JSON.stringify({ text: reply(data) })));
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const a = server.address();
        if (!a || typeof a === "string") throw new Error("Expected TCP address");
        resume(Effect.succeed({ url: `http://127.0.0.1:${a.port}/v1/messages`, server }));
      });
    }),
    ({ server }) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
  );

it.effect(
  "blocks Claude Code and custom Claude instances without an endpoint until the user cancels",
  () =>
    Effect.gen(function* () {
      const tr = yield* buildTr("t3-translation-", defaultSettings);
      for (const inst of ["claudeAgent", "work-claude"]) {
        const { manualComposer: _f, ...legacy } = manualSend(inst);
        const cmd = {
          ...legacy,
          creationSource: "mobile",
          text: inst === "work-claude" ? "Already English" : legacy.text,
        } as const;
        const { threadId, messageId } = cmd;
        const sendF = yield* tr.dispatch(cmd, false).pipe(Effect.forkChild);
        yield* expectPending(tr, threadId, messageId);
        const retryF = yield* tr.dispatch(cmd, false).pipe(Effect.forkChild);
        yield* tr.control({ threadId, action: { type: "cancel", messageId } });
        for (const eff of [Fiber.join(sendF), Fiber.join(retryF), tr.dispatch(cmd, false)])
          expect((yield* eff.pipe(Effect.flip)).message).toBe("Message cancelled.");
      }
    }),
);

it.effect(
  "leaves Chinese launches, sends and queued edits to their original non-Claude provider",
  () =>
    Effect.gen(function* () {
      const tr = yield* buildTr("t3-translation-", defaultSettings);
      for (const inst of ["codex", "antigravity", "work-agy"]) {
        const cmd = manualSend(inst);
        const { threadId, modelSelection, text, messageId, commandId, manualComposer } = cmd;
        expect(
          yield* tr.launch({
            threadId,
            commandId,
            modelSelection,
            manualComposer,
            projectId: C.ProjectId.make("workspace"),
            title: "test",
            workspaceStrategy: { type: "root" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            initialMessage: { text, messageId, attachments: [] },
          }),
        ).toBeUndefined();
        expect(yield* tr.dispatch(cmd, false)).toBeUndefined();
        expect(
          yield* tr.dispatch(
            {
              threadId,
              commandId,
              modelSelection,
              manualComposer,
              type: "queued-run.edit",
              text,
              runId: C.RunId.make(inst),
            },
            false,
          ),
        ).toBeUndefined();
        expect(
          Option.getOrThrow(
            yield* tr
              .observe({ threadId, messageIds: [messageId], itemIds: [] }, true)
              .pipe(Stream.runHead),
          ),
        ).toEqual({ available: false, enabled: false, entries: [] });
      }
    }),
);

it.effect(
  "blocks Claude runtime-request answers and approval feedback without an endpoint until cancelled, while allowing plain approvals and non-Claude responses",
  () =>
    Effect.gen(function* () {
      const [claude, codex] = [
        C.ThreadId.make("claude-question-thread"),
        C.ThreadId.make("codex-question-thread"),
      ];
      const dispatched: C.OrchestrationV2ServerCommand[] = [];
      const tr = yield* buildTr(
        "t3-translation-rq-",
        {},
        {
          getThreadShell: (id) =>
            Effect.succeed(makeShell(id, id === claude ? "claudeAgent" : "codex") as never),
          getThreadRecords: (threadId) =>
            Effect.fail(new OrchestratorProjectionError({ threadId })),
          dispatch: (c) => {
            dispatched.push(c);
            return Effect.succeed({ sequence: 1, replayed: false, storedEvents: [] } as never);
          },
        },
      );
      const resp = (t: C.ThreadId, cmd: string, r: string, extra: Record<string, unknown>) =>
        tr.dispatch(respondCmd(t, cmd, C.RuntimeRequestId.make(r), extra), false);
      expect(
        yield* resp(claude, "cmd-approve", "req-approve-1", { decision: "accept" }),
      ).toBeUndefined();
      expect(
        yield* resp(codex, "cmd-codex-answer", "req-codex-1", {
          answers: { "Which DB?": "使用 SQLite" },
        }),
      ).toBeUndefined();
      const [askReq, denyReq] = [
        C.RuntimeRequestId.make("req-ask-1"),
        C.RuntimeRequestId.make("req-deny-1"),
      ];
      const askEntry = C.runtimeRequestAnswerTranslationId(askReq);
      const askF = yield* resp(claude, "cmd-answer-1", askReq, {
        answers: { "Which database?": "使用 SQLite" },
      }).pipe(Effect.forkChild);
      yield* expectPending(tr, claude, askEntry);
      yield* tr.control({ threadId: claude, action: { type: "cancel", messageId: askEntry } });
      expect((yield* Fiber.join(askF).pipe(Effect.flip)).message).toBe("Message cancelled.");
      const denyF = yield* resp(claude, "cmd-deny-1", denyReq, {
        decision: "decline",
        feedback: "不要删除这个文件",
      }).pipe(Effect.forkChild);
      yield* expectPending(tr, claude, C.approvalFeedbackTranslationId(denyReq));
      yield* tr.cancelPending(claude);
      expect((yield* Fiber.join(denyF).pipe(Effect.flip)).message).toBe("Message cancelled.");
      expect(dispatched).toEqual([]);
    }),
);

it.effect(
  "translates runtime-request answers, approval feedback, thread.create initialMessage, thread.metadata.update continuation, and read-translates questions & proposed plans",
  () =>
    Effect.gen(function* () {
      const Q = "Which database should we use?";
      const dict: Record<string, string> = {
        "使用 SQLite": "Use SQLite",
        选项一: "Option One",
        补充说明: "Additional notes",
        不要修改配置: "Do not modify config",
        初始消息: "Initial message",
        继续执行: "Continue execution",
        Database: "数据库",
        [Q]: "我们应该使用哪个数据库？",
        "Fast local file": "快速本地文件",
        "⟦T0⟧ Implementation Plan\nAdd translation support.": "⟦T0⟧ 实施计划\n添加翻译支持。",
      };
      const server = yield* startMockServer(
        ({ targetLanguage, source }) =>
          dict[source] ?? `${targetLanguage === "English" ? "EN" : "ZH"}:${source}`,
      );
      const [t, rId, reqId, qId, pId] = [
        C.ThreadId.make("claude-full-thread"),
        C.RunId.make("run-claude-1"),
        C.RuntimeRequestId.make("req-ask-full"),
        C.TurnItemId.make("item-ask-1"),
        C.TurnItemId.make("item-plan-1"),
      ];
      const now = yield* DateTime.now;
      const base = { threadId: t, runId: rId, parentItemId: null, startedAt: now, updatedAt: now };
      const qItem = {
        ...base,
        id: qId,
        status: "waiting" as const,
        type: "user_input_request" as const,
        requestId: reqId,
        questions: [
          {
            id: Q,
            header: "Database",
            question: Q,
            options: [{ label: "SQLite", description: "Fast local file", value: "opt_sqlite" }],
            multiSelect: false,
          },
          {
            id: "Details",
            header: "Details",
            question: "Any details?",
            options: [],
            multiSelect: true,
          },
        ],
      };
      const pItem = {
        ...base,
        id: pId,
        status: "completed" as const,
        type: "proposed_plan" as const,
        planId: C.PlanId.make("plan-1"),
        markdown: "# Implementation Plan\nAdd translation support.",
        streaming: false,
      };
      const dispatched: C.OrchestrationV2ServerCommand[] = [];
      const shell = makeShell(t);
      const tr = yield* buildTr(
        "t3-translation-e2e-",
        { translation: { endpoint: server.url, model: "mock-translator" } },
        mockTm(shell, [makeRun(rId, shell, "running")], [qItem, pItem], [], dispatched),
      );
      const origAns = {
        [Q]: "opt_sqlite",
        Details: ["选项一", "补充说明", ""],
        Custom: ["使用 SQLite"],
        Skipped: "",
      };
      const trAns = {
        [Q]: "opt_sqlite",
        Details: ["Option One", "Additional notes", ""],
        Custom: ["Use SQLite"],
        Skipped: "",
      };
      expect(
        yield* tr.dispatch(
          respondCmd(t, "cmd-answers-ok", reqId, {
            answers: { ...origAns, Custom: { answers: ["使用 SQLite"] } },
          }),
          false,
        ),
      ).toBeDefined();
      yield* tr.dispatch(
        respondCmd(t, "cmd-feedback-ok", C.RuntimeRequestId.make("req-approval-2"), {
          decision: "decline",
          feedback: "不要修改配置",
        }),
        false,
      );
      yield* tr.dispatch(
        {
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: C.CommandId.make("cmd-create-msg"),
          threadId: t,
          projectId: C.ProjectId.make("proj-1"),
          title: "New thread",
          modelSelection: shell.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          initialMessage: {
            messageId: C.MessageId.make("msg-initial"),
            text: "初始消息",
            attachments: [],
          },
        },
        false,
      );
      yield* tr.dispatch(
        {
          type: "thread.metadata.update",
          commandId: C.CommandId.make("cmd-meta-cont"),
          threadId: t,
          continuation: { messageId: C.MessageId.make("msg-cont"), text: "继续执行" },
        },
        false,
      );
      expect(dispatched).toMatchObject([
        { type: "runtime-request.respond", requestId: reqId, answers: trAns },
        { type: "runtime-request.respond", decision: "decline", feedback: "Do not modify config" },
        { type: "thread.create", initialMessage: { text: "Initial message" } },
        { type: "thread.metadata.update", continuation: { text: "Continue execution" } },
      ]);

      const ready = Option.getOrThrow(
        yield* awaitFrame(
          tr,
          {
            threadId: t,
            messageIds: [C.runtimeRequestAnswerTranslationId(reqId)],
            itemIds: [qId, pId],
          },
          (f) =>
            f.entries.find((e) => e.id === qId)?.status === "ready" &&
            f.entries.find((e) => e.id === pId)?.status === "ready",
        ),
      );
      expect(
        C.parseThreadTranslationPayload(ready.entries.find((e) => e.id === qId)!.payload),
      ).toMatchObject({
        kind: "user_input_questions",
        translated: {
          [Q]: { question: "我们应该使用哪个数据库？", options: [{ description: "快速本地文件" }] },
        },
      });
      expect(ready.entries.find((e) => e.id === pId)!.text).toBe("# 实施计划\n添加翻译支持。");

      const frameIn = {
        kind: "event",
        sequence: 10,
        event: {
          type: "turn-item.updated",
          threadId: t,
          occurredAt: now,
          payload: {
            ...qItem,
            status: "completed",
            questionAnswer: {
              requestId: reqId,
              answers: trAns,
              attachmentsByQuestionId: {},
              questionTextById: { [Q]: Q },
            },
          },
        },
      };
      expect(yield* tr.remote.frame(t, frameIn as never, true)).toMatchObject({
        kind: "event",
        event: {
          type: "turn-item.updated",
          payload: {
            type: "user_input_request",
            questions: [
              { question: "我们应该使用哪个数据库？", options: [{ value: "opt_sqlite" }] },
              {},
            ],
            questionAnswer: {
              questionTextById: { [Q]: "我们应该使用哪个数据库？" },
              answers: origAns,
            },
          },
        },
      });
    }),
);

it.live(
  "drops pruned turn-item translations via retention stream, skips reasoning, and skips internal rollover messages",
  () =>
    Effect.gen(function* () {
      const t = C.ThreadId.make("thread-rollover-prune");
      const [nRun, rRun] = [C.RunId.make("run-normal"), C.RunId.make("run-rollover")];
      const [ansId, rollId] = [
        C.MessageId.make("msg-answer"),
        C.MessageId.make("msg-rollover-anchor"),
      ];
      const [planId, reasId] = [
        C.TurnItemId.make("ti-plan-pruned"),
        C.TurnItemId.make("ti-reasoning-skipped"),
      ];
      const now = DateTime.makeUnsafe("2026-12-05T00:00:00.000Z");
      const prunedPubSub = yield* PubSub.unbounded<ThreadRetentionPrunedItemsEvent>();
      const subscribed = yield* Deferred.make<void>();
      const shell = makeShell(t);
      const msgs = [
        {
          id: ansId,
          threadId: t,
          runId: nRun,
          role: "assistant",
          text: "可见助手回复",
          streaming: false,
          createdAt: now,
        },
        {
          id: rollId,
          threadId: t,
          runId: rRun,
          role: "assistant",
          text: "内部换芯确认",
          streaming: false,
          createdAt: now,
          rolloverKind: "anchor",
        },
      ];
      const itemBase = {
        threadId: t,
        runId: nRun,
        parentItemId: null,
        status: "completed",
        startedAt: now,
        updatedAt: now,
        streaming: false,
      };
      const items = [
        {
          ...itemBase,
          id: planId,
          type: "proposed_plan",
          planId: "plan-pruned",
          markdown: "# 待剪枝的计划",
        },
        {
          ...itemBase,
          id: reasId,
          type: "reasoning",
          text: "Internal reasoning that should not be translated",
        },
      ];
      const tr = yield* buildTr(
        "t3-translation-prune-",
        { translation: { endpoint: "https://example.invalid/messages", model: "test-model" } },
        mockTm(
          shell,
          [
            makeRun(nRun, shell, "completed"),
            makeRun(rRun, shell, "completed", { rolloverKind: "anchor" }),
          ],
          items,
          msgs,
        ),
        {
          streamPrunedItems: Stream.unwrap(
            PubSub.subscribe(prunedPubSub).pipe(
              Effect.tap(() => Deferred.succeed(subscribed, undefined)),
              Effect.map(Stream.fromSubscription),
            ),
          ),
        } as unknown as ThreadRetentionService["Service"],
      );
      yield* Deferred.await(subscribed);
      const init = Option.getOrThrow(
        yield* awaitFrame(
          tr,
          { threadId: t, messageIds: [ansId, rollId], itemIds: [planId, reasId] },
          (f) => f.entries.some((e) => e.id === ansId) && f.entries.some((e) => e.id === planId),
        ),
      );
      expect([
        init.entries.some((e) => e.id === rollId),
        init.entries.some((e) => e.id === reasId),
      ]).toEqual([false, false]);
      const afterF = yield* awaitFrame(
        tr,
        { threadId: t, messageIds: [ansId], itemIds: [planId] },
        (f) => f.entries.some((e) => e.id === ansId) && !f.entries.some((e) => e.id === planId),
        false,
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* PubSub.publish(prunedPubSub, { threadId: t, itemIds: [planId] });
      expect(Option.getOrThrow(yield* Fiber.join(afterF)).entries.map((e) => e.id)).toEqual([
        ansId,
      ]);
    }),
);
