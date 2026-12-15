// oxlint-disable effecttsgo/node-builtin-import -- Local mock HTTP server and temp policy fixture for router tests.
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { completeAuxText, extractJsonObject } from "./AuxModelRouter.ts";
import { CONTEXT_POLICY_FILENAME, readContextPolicySync } from "./ContextPolicy.ts";

type ReqBody = {
  model?: string;
  max_tokens?: number;
  stream?: boolean;
  system?: unknown;
  messages?: unknown;
};

describe("AuxModelRouter & ContextPolicy", () => {
  const servers: NodeHttp.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections?.();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  function startRawServer(
    onRequest: (body: ReqBody, req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
  ) {
    return new Promise<{
      url: string;
      seen: Array<{ body: ReqBody; headers: NodeHttp.IncomingHttpHeaders }>;
    }>((resolve) => {
      const seen: Array<{ body: ReqBody; headers: NodeHttp.IncomingHttpHeaders }> = [];
      const server = NodeHttp.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const parsed = JSON.parse(raw) as ReqBody;
          seen.push({ body: parsed, headers: req.headers });
          onRequest(parsed, req, res);
        });
      });
      servers.push(server);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve({ url: `http://127.0.0.1:${port}/v1/anthropic/v1/messages`, seen });
      });
    });
  }

  const startMockServer = (
    handler: (
      body: ReqBody,
      headers: NodeHttp.IncomingHttpHeaders,
    ) => { status: number; json: unknown },
  ) =>
    startRawServer((body, req, res) => {
      const reply = handler(body, req.headers);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.json));
    });

  it("fails over immediately on 429, sends Claude Code headers, and bumps max_tokens for thinking models", async () => {
    const mock = await startMockServer((body) =>
      body.model === "m1"
        ? { status: 429, json: { error: "throttled" } }
        : { status: 200, json: { content: [{ type: "text", text: `ok-from-${body.model}` }] } },
    );

    const result = await completeAuxText(undefined, {
      profile: "decision",
      system: "Be concise.",
      messages: [{ role: "user", content: "ping" }],
      maxTokens: 512,
      modelsOverride: ["m1", "m2"],
      policyOverride: {
        endpoint: mock.url,
        apiKey: "test",
        retryDelayMs: 50,
        perRequestTimeoutMs: 5000,
        totalTimeoutMs: 5000,
        thinkingModels: ["m2"],
      },
    });

    expect(result.text).toBe("ok-from-m2");
    expect(result.model).toBe("m2");
    const m1Call = mock.seen.find((c) => c.body.model === "m1");
    const m2Call = mock.seen.find((c) => c.body.model === "m2");
    expect(m2Call?.body.max_tokens).toBe(4096);
    expect(m2Call?.body.system).toEqual([{ type: "text", text: "Be concise." }]);
    expect(m2Call?.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "ping" }] },
    ]);
    expect(m2Call?.headers["user-agent"]).toContain("claude-cli/");
    expect(m2Call?.headers["x-app"]).toBe("cli");
    expect(m2Call?.headers["anthropic-beta"]).toContain("claude-code-20250219");
    expect(m2Call?.headers["x-stainless-os"]).toBe("Linux");
    expect(m2Call?.headers["x-claude-code-session-id"]).toBeTruthy();
    if (m1Call) {
      expect(m1Call.headers["x-claude-code-session-id"]).toBe(
        m2Call?.headers["x-claude-code-session-id"],
      );
      expect(m1Call.headers["x-stainless-retry-count"]).toBe("0");
      expect(m2Call?.headers["x-stainless-retry-count"]).toBe("1");
    }
  });

  it("retries after retryDelayMs when all models return 429 on first pass", async () => {
    let count = 0;
    const mock = await startMockServer((body) =>
      ++count <= 2
        ? { status: 429, json: { error: "busy" } }
        : { status: 200, json: { content: [{ type: "text", text: `recovered-${body.model}` }] } },
    );

    const result = await completeAuxText(undefined, {
      profile: "vision",
      messages: [{ role: "user", content: "ping" }],
      modelsOverride: ["a", "b"],
      policyOverride: {
        endpoint: mock.url,
        apiKey: "test",
        retryDelayMs: 100,
        perRequestTimeoutMs: 5000,
        totalTimeoutMs: 5000,
      },
    });

    expect(result.attempts).toBe(3);
    expect(result.text).toMatch(/^recovered-/);
  });

  it("retries HTTP 429 indefinitely past totalTimeoutMs until a model succeeds", async () => {
    let count = 0;
    const mock = await startMockServer((body) =>
      ++count <= 5
        ? { status: 429, json: { error: "rate_limited" } }
        : {
            status: 200,
            json: { content: [{ type: "text", text: `ok-after-429-${body.model}` }] },
          },
    );

    const result = await completeAuxText(undefined, {
      profile: "decision",
      messages: [{ role: "user", content: "ping" }],
      modelsOverride: ["m1"],
      policyOverride: {
        endpoint: mock.url,
        apiKey: "test",
        retryDelayMs: 15,
        perRequestTimeoutMs: 5000,
        totalTimeoutMs: 25,
      },
    });

    expect(result.attempts).toBe(6);
    expect(result.text).toBe("ok-after-429-m1");
  });

  it("sends stream: true and aggregates Anthropic SSE text_delta events", async () => {
    const mock = await startRawServer((_body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", content_block: { type: "text", text: "你好" } })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "，世界" } })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
    });

    const result = await completeAuxText(undefined, {
      profile: "decision",
      messages: [{ role: "user", content: "hi" }],
      modelsOverride: ["m1"],
      policyOverride: { endpoint: mock.url, apiKey: "test" },
    });

    expect(mock.seen[0]?.body.stream).toBe(true);
    expect(result.text).toBe("你好，世界");
  });

  it("hot-reloads context-policy.json when modified", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-policy-"));
    tempDirs.push(dir);
    const filePath = NodePath.join(dir, CONTEXT_POLICY_FILENAME);
    NodeFS.writeFileSync(filePath, JSON.stringify({ context: { tokenWarn: 180000 } }));
    expect(readContextPolicySync(dir).context.tokenWarn).toBe(180000);

    NodeFS.writeFileSync(filePath, JSON.stringify({ context: { tokenWarn: 210000 } }));
    const nextSec = Math.floor(NodeFS.statSync(filePath).mtimeMs / 1000) + 5;
    NodeFS.utimesSync(filePath, nextSec, nextSec);
    expect(readContextPolicySync(dir).context.tokenWarn).toBe(210000);
  });

  it("extracts JSON objects from fenced or prose responses", () => {
    expect(extractJsonObject('```json\n{"decision":"wait","confidence":0.6}\n```')).toEqual({
      decision: "wait",
      confidence: 0.6,
    });
  });

  it("rotates across the entire model pool until success when rotateUntilSuccess is set", async () => {
    let count = 0;
    const mock = await startMockServer((body) =>
      ++count <= 6
        ? { status: count % 2 === 0 ? 500 : 429, json: { error: "busy" } }
        : { status: 200, json: { content: [{ type: "text", text: `ok-${body.model}` }] } },
    );

    const result = await completeAuxText(undefined, {
      profile: "translation",
      messages: [{ role: "user", content: "ping" }],
      modelsOverride: ["m1", "m2", "m3", "m4", "m5"],
      rotateUntilSuccess: true,
      policyOverride: {
        endpoint: mock.url,
        apiKey: "test",
        retryDelayMs: 10,
        perRequestTimeoutMs: 5000,
        totalTimeoutMs: 15,
      },
    });

    expect(result.attempts).toBe(7);
    expect(result.text).toMatch(/^ok-m\d$/);
    expect(new Set(mock.seen.map((c) => c.body.model)).size).toBe(5);
  });

  it("aborts a stalled SSE stream on idle timeout and rotates to the next model", async () => {
    let stalledClosed = false;
    const mock = await startRawServer((body, req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mock.seen.length === 1) {
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start" })}\n\n`);
        req.on("close", () => {
          stalledClosed = true;
        });
        return;
      }
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: `ok-from-${body.model}` } })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
    });

    const result = await completeAuxText(undefined, {
      profile: "decision",
      messages: [{ role: "user", content: "ping" }],
      modelsOverride: ["m1", "m2"],
      policyOverride: {
        endpoint: mock.url,
        apiKey: "test",
        retryDelayMs: 20,
        perRequestTimeoutMs: 5000,
        totalTimeoutMs: 5000,
        streamIdleTimeoutMs: 80,
        streamFirstTextTimeoutMs: 500,
        streamTotalTimeoutMs: 2000,
      },
    });

    expect(mock.seen).toHaveLength(2);
    expect(mock.seen[0]?.body.model).not.toBe(mock.seen[1]?.body.model);
    expect(result.model).toBe(mock.seen[1]?.body.model);
    expect(result.text).toBe(`ok-from-${mock.seen[1]?.body.model}`);
    expect(stalledClosed).toBe(true);
  });

  it("aborts a thinking-only SSE stream on first-text timeout and rotates to the next model", async () => {
    const intervals: Array<ReturnType<typeof setInterval>> = [];
    const mock = await startRawServer((body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mock.seen.length === 1) {
        res.flushHeaders();
        // oxlint-disable-next-line effecttsgo/global-timers -- Mock SSE emitter timer in unit test.
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) return clearInterval(timer);
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "." } })}\n\n`,
          );
        }, 25);
        intervals.push(timer);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: `real-text-${body.model}` } })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
    });

    try {
      const result = await completeAuxText(undefined, {
        profile: "vision",
        messages: [{ role: "user", content: "describe" }],
        modelsOverride: ["think-hang", "fast-ok"],
        policyOverride: {
          endpoint: mock.url,
          apiKey: "test",
          retryDelayMs: 20,
          perRequestTimeoutMs: 5000,
          totalTimeoutMs: 5000,
          streamIdleTimeoutMs: 500,
          streamFirstTextTimeoutMs: 120,
          streamTotalTimeoutMs: 2000,
        },
      });

      expect(mock.seen).toHaveLength(2);
      expect(result.model).toBe(mock.seen[1]?.body.model);
      expect(result.text).toBe(`real-text-${mock.seen[1]?.body.model}`);
    } finally {
      for (const timer of intervals) clearInterval(timer);
    }
  });

  it("rotates to the next model when the first model emits an SSE error or empty text", async () => {
    const mock = await startRawServer((body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mock.seen.length === 1) {
        res.write(
          `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: "upstream reset" } })}\n\n`,
        );
      } else if (mock.seen.length === 2) {
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      } else {
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: `third-ok-${body.model}` } })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      }
      res.end();
    });

    const result = await completeAuxText(undefined, {
      profile: "decision",
      messages: [{ role: "user", content: "ping" }],
      modelsOverride: ["m1", "m2", "m3"],
      policyOverride: {
        endpoint: mock.url,
        apiKey: "test",
        retryDelayMs: 20,
        perRequestTimeoutMs: 5000,
        totalTimeoutMs: 5000,
      },
    });

    expect(mock.seen).toHaveLength(3);
    expect(result.text).toBe(`third-ok-${mock.seen[2]?.body.model}`);
  });
});
