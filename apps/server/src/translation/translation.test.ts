// oxlint-disable effecttsgo/node-builtin-import -- Reopens a disposable SQLite file to exercise recovery.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TranslationStore } from "./TranslationStore.ts";
import {
  extractHtmlTextSpans,
  extractSvgTextSpans,
  maskTranslationSource,
  needsReadTranslation,
  readTranslationEvents,
  replaceSvgTextSpans,
  restoreTranslation,
} from "./translate.ts";

const submit = (db: TranslationStore, id: string, at: number, translate = true) =>
  db.enqueue({
    thread: "thread",
    id,
    at,
    request: "{}",
    source: `中文 ${id}`,
    command: id,
    translate,
  });

describe("translation queue", () => {
  it("purges rewound sources, translated edits and summaries without reviving an active job", () => {
    const db = new TranslationStore(":memory:");
    try {
      for (let at = 1; at <= 24; at++)
        db.observe({
          thread: "thread",
          id: String(at),
          at,
          original: "answer " + at,
          role: "assistant",
          translate: true,
        });
      db.checkpoint("thread");
      const edit = db.enqueue({
        thread: "thread",
        id: "edit",
        command: "edit",
        at: 25,
        source: "original edit",
        request: JSON.stringify({ targetId: "24" }),
        translate: true,
      });
      expect(db.setWorking(edit)).toBe(true);
      expect(
        db
          .removeHistory("thread", ["24"])
          .map((j) => j.id)
          .sort(),
      ).toEqual(["24", "edit", "~memory:24"]);
      expect(db.finish(edit, "late", 30)).toBe(false);
      expect(db.get("thread", "23")).toBeDefined();
      db.setEnabled("thread", false);
      db.removeHistory("thread");
      expect(db.threadIds()).toEqual([]);
      expect(db.enabled("thread")).toBe(true);
    } finally {
      db.close();
    }
  });
  it("keeps pre-upgrade jobs and mixed-provider memory out of Claude history", () => {
    using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-translation-"));
    const file = NodePath.join(dir.path, "translations.sqlite3");
    const before = new TranslationStore(file);
    for (let at = 1; at <= 24; at++)
      before.observe({
        thread: "thread",
        id: String(at),
        at,
        original: "Old provider",
        role: "assistant",
        translate: false,
      });
    before.checkpoint("thread");
    const prompt = submit(before, "old-prompt", 30);
    before.close();
    const old = new NodeSqlite.DatabaseSync(file);
    old.exec("ALTER TABLE translation_jobs DROP COLUMN claude_scope");
    old.close();
    const db = new TranslationStore(file);
    try {
      expect(db.context(prompt, 8)).toEqual([]);
      expect(db.memoryBefore(prompt, true)).toBeUndefined();
      expect(db.entries("thread", ["1"])).toEqual([]);
      expect(db.next(false)).toBeUndefined();
      expect(db.next(true)?.id).toBe("old-prompt");
      db.observe({
        thread: "thread",
        id: "1",
        at: 1,
        original: "Verified Claude response",
        role: "assistant",
        translate: true,
      });
      expect(db.next(false)?.id).toBe("1");
      expect(db.context(prompt, 8).map((row) => row.original)).toEqual([
        "Verified Claude response",
      ]);
    } finally {
      db.close();
    }
  });

  it("keeps a failing send ahead of later messages and cancels a response that arrives late", () => {
    const db = new TranslationStore(":memory:");
    try {
      const first = submit(db, "first", 100);
      submit(db, "second", 200, false);
      expect(db.next(true)?.id).toBe("first");
      expect(db.setWorking(first)).toBe(true);
      expect(db.next(true)).toBeUndefined();
      expect(db.finish(first, null, 400)).toBe(true);
      const retry = db.next(true)!;
      expect(retry).toMatchObject({ id: "first", status: "retrying", retry_at: 1400, attempts: 1 });
      expect(db.setWorking(retry)).toBe(true);
      expect(db.cancel("thread", "first")).toBe(true);
      expect(db.finish(retry, "late response", 1401)).toBe(false);
      expect(db.next(true)?.id).toBe("second");
      expect(db.byCommand("first")?.status).toBe("cancelled");
    } finally {
      db.close();
    }
  });

  it("automatically retries a previously failed Claude reply across restarts until a translation succeeds", () => {
    using directory = NodeFS.mkdtempDisposableSync(
      NodePath.join(NodeOS.tmpdir(), "t3-translation-"),
    );
    const file = NodePath.join(directory.path, "translations.sqlite3");
    const initial = new TranslationStore(file);
    initial.observe({
      thread: "thread",
      id: "reply",
      role: "assistant",
      at: 100,
      original: "Result",
      translate: true,
    });
    initial.close();
    const legacy = new NodeSqlite.DatabaseSync(file);
    legacy.exec("UPDATE translation_jobs SET status='failed', attempts=4");
    legacy.close();
    const db = new TranslationStore(file);
    try {
      let job = db.next(false)!;
      expect(job.status).toBe("retrying");
      for (const now of [200, 1200, 2200]) {
        expect(db.setWorking(job)).toBe(true);
        expect(db.finish(job, null, now)).toBe(true);
        db.setEnabled("thread", false);
        expect(db.next(false)).toBeUndefined();
        db.setEnabled("thread", true);
        job = db.next(false)!;
        expect(job.retry_at).toBe(now + 1000);
      }
      expect(db.setWorking(job)).toBe(true);
      expect(db.finish(job, "结果", job.retry_at)).toBe(true);
      expect(db.next(false)).toBeUndefined();
      expect(db.get("thread", "reply")).toMatchObject({
        text: "结果",
        attempts: 7,
        status: "ready",
        retry_at: 0,
      });
    } finally {
      db.close();
    }
  });

  it("prioritizes newest assistant messages over turn-items and clears legacy queued thinking jobs on startup", () => {
    using directory = NodeFS.mkdtempDisposableSync(
      NodePath.join(NodeOS.tmpdir(), "t3-translation-"),
    );
    const file = NodePath.join(directory.path, "translations.sqlite3");
    const initial = new TranslationStore(file);
    initial.observe({
      thread: "thread",
      id: "turn-item:provider:claudeAgent:native-item:msg_1%3Athinking%3A0",
      role: "assistant",
      at: 100,
      original: "Old thinking block",
      translate: true,
    });
    initial.observe({
      thread: "thread",
      id: "turn-item:provider:claudeAgent:native-item:msg_2%3Aplan%3A0",
      role: "assistant",
      at: 200,
      original: "Proposed plan",
      translate: true,
    });
    initial.observe({
      thread: "thread",
      id: "message:provider:claudeAgent:native-item:msg_3%3Atext%3A0",
      role: "assistant",
      at: 300,
      original: "Older reply",
      translate: true,
    });
    initial.observe({
      thread: "thread",
      id: "message:provider:claudeAgent:native-item:msg_4%3Atext%3A0",
      role: "assistant",
      at: 400,
      original: "Latest reply",
      translate: true,
    });
    initial.close();

    const db = new TranslationStore(file);
    try {
      expect(
        db.get("thread", "turn-item:provider:claudeAgent:native-item:msg_1%3Athinking%3A0")?.status,
      ).toBe("ready");

      const first = db.next(false)!;
      expect(first.id).toBe("message:provider:claudeAgent:native-item:msg_4%3Atext%3A0");
      expect(db.setWorking(first)).toBe(true);
      expect(db.finish(first, "最新回复", 500)).toBe(true);

      const second = db.next(false)!;
      expect(second.id).toBe("message:provider:claudeAgent:native-item:msg_3%3Atext%3A0");
      expect(db.setWorking(second)).toBe(true);
      expect(db.finish(second, "旧回复", 501)).toBe(true);

      const third = db.next(false)!;
      expect(third.id).toBe("turn-item:provider:claudeAgent:native-item:msg_2%3Aplan%3A0");
    } finally {
      db.close();
    }
  });

  it("replays the same admitted command across restart and keeps the translation for history", () => {
    using directory = NodeFS.mkdtempDisposableSync(
      NodePath.join(NodeOS.tmpdir(), "t3-translation-"),
    );
    const file = NodePath.join(directory.path, "translations.sqlite3");
    const first = new TranslationStore(file);
    const queued = submit(first, "prompt", 100);
    expect(first.setWorking(queued)).toBe(true);
    first.close();

    const second = new TranslationStore(file);
    const recovered = second.next(true)!;
    expect(recovered).toMatchObject({ id: "prompt", status: "queued" });
    expect(second.setWorking(recovered)).toBe(true);
    expect(second.finish(recovered, "English prompt", 200)).toBe(true);
    const ready = second.next(true)!;
    expect(second.takeForDelivery(ready)).toBe(true);
    expect(second.cancel("thread", "prompt")).toBe(false);
    second.close();

    const third = new TranslationStore(file);
    try {
      const replay = third.next(true)!;
      expect(replay).toMatchObject({ text: "English prompt", command: "prompt" });
      expect(third.takeForDelivery(replay)).toBe(true);
      third.settleDelivery(replay, true);
      expect(third.next(true)).toBeUndefined();
      expect(third.entries("thread", ["prompt"])).toEqual([
        expect.objectContaining({
          status: "ready",
          delivery: "sent",
          original: "中文 prompt",
          text: "English prompt",
        }),
      ]);
    } finally {
      third.close();
    }
  });

  it("uses only earlier context in the same thread and checkpoints every 24 messages", () => {
    const db = new TranslationStore(":memory:");
    try {
      for (let i = 1; i <= 24; i += 1) {
        db.observe({
          thread: "thread",
          id: `assistant-${i}`,
          at: i * 10,
          original: `Assistant message ${i}`,
          role: "assistant",
          translate: false,
        });
      }
      db.observe({
        thread: "other",
        id: "other-assistant",
        at: 15,
        original: "Other thread",
        role: "assistant",
        translate: false,
      });
      const pending = submit(db, "pending", 115);
      db.checkpoint("thread");
      const memory = db.next(false)!;
      expect(memory.role).toBe("memory");
      expect(db.context(memory, 24)).toHaveLength(24);
      expect(db.context(pending, 8).map(({ original }) => original)).toEqual(
        Array.from({ length: 8 }, (_, index) => `Assistant message ${index + 4}`),
      );
    } finally {
      db.close();
    }
  });

  it("shows the translated edit on the original message without changing its delivery receipt", () => {
    const db = new TranslationStore(":memory:");
    try {
      const original = submit(db, "message", 100, false);
      expect(db.takeForDelivery(original)).toBe(true);
      db.settleDelivery(original, true);
      const edit = db.enqueue({
        thread: "thread",
        id: "edit",
        at: 200,
        command: "edit-command",
        source: "修改后的中文",
        request: '{"targetId":"message"}',
        translate: true,
      });
      expect(db.setWorking(edit)).toBe(true);
      expect(db.finish(edit, "Edited English", 250)).toBe(true);
      expect(db.entries("thread", ["message"])[0]?.original).toBe("中文 message");
      const ready = db.next(true)!;
      expect(db.takeForDelivery(ready)).toBe(true);
      db.settleDelivery(ready, true);
      expect(db.entries("thread", ["message"])).toEqual([
        expect.objectContaining({
          id: "message",
          original: "修改后的中文",
          text: "Edited English",
        }),
      ]);
      expect(db.byCommand("message")?.text).toBe("中文 message");
    } finally {
      db.close();
    }
  });

  it("removes pruned read-side items without deleting Q&A messages, outbound entries, or rolling memory", () => {
    const db = new TranslationStore(":memory:");
    try {
      for (let i = 1; i <= 24; i += 1) {
        db.observe({
          thread: "thread",
          id: i === 2 ? "ti:reason:1" : `msg:${i}`,
          at: i * 10,
          original: `English content ${i}`,
          role: "assistant",
          translate: false,
        });
      }
      db.checkpoint("thread");
      const sent = submit(db, "user-1", 300, false);
      expect(db.takeForDelivery(sent)).toBe(true);
      db.settleDelivery(sent, true);

      expect(db.readIds("thread")).toContain("ti:reason:1");
      expect(db.readIds("thread")).not.toContain("user-1");

      const removed = db.removeItems("thread", ["ti:reason:1", "user-1", "~memory:msg:24"]);
      expect(removed.map((row) => row.id)).toEqual(["ti:reason:1"]);
      expect(db.get("thread", "ti:reason:1")).toBeUndefined();
      expect(db.get("thread", "msg:1")).toBeDefined();
      expect(db.get("thread", "user-1")).toBeDefined();
      expect(db.get("thread", "~memory:msg:24")).toBeDefined();
    } finally {
      db.close();
    }
  });
});

describe("translation endpoint", () => {
  it("preserves code and link destinations and rejects missing protected text", () => {
    const source = maskTranslationSource(
      "修复 `src/index.ts`，[说明](https://example.test)\n\n```sh\npm --fix\n```",
    );
    expect(needsReadTranslation("已完成 `src/index.ts`")).toBe(false);
    expect(() => restoreTranslation(source, source.masked, "user")).toThrow("into English");
    expect(
      restoreTranslation(source, source.masked.replace("修复", "Fix").replace("说明", "details")),
    ).toBe("Fix `src/index.ts`，[details](https://example.test)\n\n```sh\npm --fix\n```");
    expect(() => restoreTranslation(source, "Fix the entry point")).toThrow("protected");
    const command = maskTranslationSource("/goal 修复测试");
    expect(restoreTranslation(command, command.masked.replace("修复测试", "Fix the tests"))).toBe(
      "/goal Fix the tests",
    );
    expect(() => restoreTranslation(command, "prefix " + command.masked)).toThrow("slash command");
  });

  it("stops bare URLs and local paths before CJK prose, full-width punctuation, and unmatched delimiters", () => {
    const cjk = maskTranslationSource(
      "可以参考文档（https://aaronneal.online/docs/m4/），本地也有一份（D:\\projects\\M4）可以参考它多种材质的混合思路，以及如何使用噪声。",
    );
    expect(cjk.protectedText).toEqual(["https://aaronneal.online/docs/m4/", "D:\\projects\\M4"]);
    expect(cjk.masked).toBe(
      "可以参考文档（⟦T0⟧），本地也有一份（⟦T1⟧）可以参考它多种材质的混合思路，以及如何使用噪声。",
    );

    const balanced = maskTranslationSource(
      "See (https://en.wikipedia.org/wiki/Foo_(bar)), and (./src/app/(auth)/page.tsx).",
    );
    expect(balanced.protectedText).toEqual([
      "https://en.wikipedia.org/wiki/Foo_(bar)",
      "./src/app/(auth)/page.tsx",
    ]);
    expect(balanced.masked).toBe("See (⟦T0⟧), and (⟦T1⟧).");

    const tightCjk = maskTranslationSource("看下 /apps/server/src/index.ts的逻辑，或者苹果/香蕉");
    expect(tightCjk.protectedText).toEqual(["/apps/server/src/index.ts"]);
    expect(tightCjk.masked).toBe("看下 ⟦T0⟧的逻辑，或者苹果/香蕉");
  });

  it("recognizes a complete event stream and discards a truncated response", async () => {
    const response = (stopReason: string, done: boolean) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          const events = [
            { type: "content_block_delta", delta: { type: "text_delta", text: '{"text":"中文"}' } },
            { type: "message_delta", delta: { stop_reason: stopReason } },
            ...(done ? [{ type: "message_stop" }] : []),
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join("");
          const bytes = encoder.encode(events);
          controller.enqueue(bytes.subarray(0, 90));
          controller.enqueue(bytes.subarray(90));
          controller.close();
        },
      });
    await expect(readTranslationEvents(response("end_turn", true))).resolves.toBe(
      '{"text":"中文"}',
    );
    await expect(readTranslationEvents(response("max_tokens", true))).rejects.toThrow("complete");
    await expect(readTranslationEvents(response("end_turn", false))).rejects.toThrow("complete");
  });

  it("aborts stalled translation event streams on idle or thinking-only first-text timeout", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start() {
        // Never emits chunks or closes.
      },
    });
    const controller1 = new AbortController();
    await expect(
      readTranslationEvents(stalled, {
        controller: controller1,
        timeouts: { idleTimeoutMs: 60, firstTextTimeoutMs: 500, totalTimeoutMs: 1000 },
      }),
    ).rejects.toThrow(/stalled/i);
    expect(controller1.signal.aborted).toBe(true);

    let timer: ReturnType<typeof setInterval> | undefined;
    const thinkingOnly = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const encoder = new TextEncoder();
        // oxlint-disable-next-line effecttsgo/global-timers -- Mock SSE emitter timer in unit test.
        timer = setInterval(() => {
          try {
            ctrl.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "." } })}\n\n`,
              ),
            );
          } catch {
            clearInterval(timer);
          }
        }, 20);
      },
      cancel() {
        clearInterval(timer);
      },
    });
    const controller2 = new AbortController();
    try {
      await expect(
        readTranslationEvents(thinkingOnly, {
          controller: controller2,
          timeouts: { idleTimeoutMs: 500, firstTextTimeoutMs: 100, totalTimeoutMs: 1000 },
        }),
      ).rejects.toThrow(/no text/i);
      expect(controller2.signal.aborted).toBe(true);
    } finally {
      clearInterval(timer);
    }
  });

  it("queues manual file translations even when thread translation is disabled, isolates context, re-queues on change, and cleans up with the thread", () => {
    const db = new TranslationStore(":memory:");
    try {
      db.setEnabled("thread", false);
      db.observe({
        thread: "thread",
        id: "file:Docs/Terrain3D.md",
        at: 100,
        original: "# Terrain v1",
        role: "assistant",
        translate: true,
      });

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
      expect(db.setWorking(job!)).toBe(true);
      expect(db.finish(job!, "# 地形 v1", 101)).toBe(true);

      // File translations must not pollute chat translation context.
      const msg = submit(db, "prompt", 200);
      expect(db.context(msg, 8)).toEqual([]);

      // When the file changes, observing the new content re-queues translation automatically.
      expect(
        db.observe({
          thread: "thread",
          id: "file:Docs/Terrain3D.md",
          at: 300,
          original: "# Terrain v2",
          role: "assistant",
          translate: true,
        }),
      ).toBe(true);
      expect(db.next(false)).toMatchObject({
        id: "file:Docs/Terrain3D.md",
        status: "queued",
        original: "# Terrain v2",
      });

      // Thread deletion removes cached file translations.
      db.removeHistory("thread");
      expect(db.get("thread", "file:Docs/Terrain3D.md")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("extracts and replaces only translatable SVG text nodes while preserving markup, styles, and entities", () => {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">',
      "  <!-- Comment: Do not translate -->",
      "  <style>.label { font-family: sans-serif; }</style>",
      "  <title>Architecture Diagram</title>",
      '  <path d="M0 0 L100 100" data-note="a > b"/>',
      '  <text x="10" y="20">  Input &amp; Output  <tspan dy="16">100%</tspan><tspan dy="16">Render Loop</tspan></text>',
      '  <foreignObject x="0" y="50" width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><span>User Request</span></div></foreignObject>',
      "</svg>",
    ].join("\n");

    const spans = extractSvgTextSpans(svg);
    expect(spans.map((span) => span.text)).toEqual([
      "Architecture Diagram",
      "Input & Output",
      "Render Loop",
      "User Request",
    ]);

    const translated = replaceSvgTextSpans(
      svg,
      spans,
      new Map([
        ["Architecture Diagram", "架构图"],
        ["Input & Output", "输入 & 输出 <主>"],
        ["Render Loop", "渲染循环"],
        ["User Request", "用户请求"],
      ]),
    );

    expect(translated).toBe(
      [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">',
        "  <!-- Comment: Do not translate -->",
        "  <style>.label { font-family: sans-serif; }</style>",
        "  <title>架构图</title>",
        '  <path d="M0 0 L100 100" data-note="a > b"/>',
        '  <text x="10" y="20">  输入 &amp; 输出 &lt;主&gt;  <tspan dy="16">100%</tspan><tspan dy="16">渲染循环</tspan></text>',
        '  <foreignObject x="0" y="50" width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><span>用户请求</span></div></foreignObject>',
        "</svg>",
      ].join("\n"),
    );
  });

  it("extracts and replaces HTML text nodes while skipping scripts, styles, code, and base64 images", () => {
    const html = [
      "<!doctype html>",
      '<html><head><meta charset="utf-8">',
      "<style>.row > .wide { color: red; }</style>",
      "<script>if (a < b && c > d) { console.log('Keep English'); }</script>",
      "</head><body>",
      "  <!-- HTML comment -->",
      '  <img src="data:image/png;base64,iVBORw0KGgo=">',
      "  <h2>Shore &amp; Collision</h2>",
      "  <p><b>Original.</b> Red = gameplay boundary in <code>Docs/Terrain3D.md</code>.</p>",
      "  <p>在 UE 5.8 中使用 Nanite</p>",
      '  <svg><path d="M0 0"/><text>Legend Label</text></svg>',
      "</body></html>",
    ].join("\n");

    const spans = extractHtmlTextSpans(html);
    expect(spans.map((span) => span.text)).toEqual([
      "Shore & Collision",
      "Original.",
      "Red = gameplay boundary in",
      "Legend Label",
    ]);

    const translated = replaceSvgTextSpans(
      html,
      spans,
      new Map([
        ["Shore & Collision", "水岸与碰撞"],
        ["Original.", "原版。"],
        ["Red = gameplay boundary in", "红色 = 玩法边界，见"],
        ["Legend Label", "图例标签"],
      ]),
    );

    expect(translated).toBe(
      [
        "<!doctype html>",
        '<html><head><meta charset="utf-8">',
        "<style>.row > .wide { color: red; }</style>",
        "<script>if (a < b && c > d) { console.log('Keep English'); }</script>",
        "</head><body>",
        "  <!-- HTML comment -->",
        '  <img src="data:image/png;base64,iVBORw0KGgo=">',
        "  <h2>水岸与碰撞</h2>",
        "  <p><b>原版。</b> 红色 = 玩法边界，见 <code>Docs/Terrain3D.md</code>.</p>",
        "  <p>在 UE 5.8 中使用 Nanite</p>",
        '  <svg><path d="M0 0"/><text>图例标签</text></svg>',
        "</body></html>",
      ].join("\n"),
    );
  });
});
