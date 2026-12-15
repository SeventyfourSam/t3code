// oxlint-disable effecttsgo/node-builtin-import -- Local mock HTTP server and temp policy fixture for router tests.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as VisionHandlers from "../mcp/toolkits/vision/handlers.ts";
import { VisionToolkit } from "../mcp/toolkits/vision/tools.ts";
import {
  AuxModelError,
  type AuxRequestInput,
  completeAuxText,
  extractJsonObject,
} from "./AuxModelRouter.ts";
import { CONTEXT_POLICY_FILENAME, readContextPolicySync } from "./ContextPolicy.ts";
import * as PeekImageService from "./PeekImageService.ts";

type ReqBody = {
  model?: string;
  max_tokens?: number;
  stream?: boolean;
  system?: unknown;
  messages?: unknown;
};
const sse = (...events: Array<Record<string, unknown>>) =>
  events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const textDelta = (text: string) => ({
  type: "content_block_delta",
  delta: { type: "text_delta", text },
});
const okJson = (text: string) => ({ status: 200, json: { content: [{ type: "text", text }] } });

describe("AuxModelRouter & ContextPolicy", () => {
  const servers: NodeHttp.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
    for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  const start = (
    onReq: (
      b: ReqBody,
      req: NodeHttp.IncomingMessage,
      res: NodeHttp.ServerResponse,
      n: number,
    ) => void,
    isSse = false,
  ) =>
    new Promise<{
      url: string;
      seen: Array<{ body: ReqBody; headers: NodeHttp.IncomingHttpHeaders }>;
    }>((resolve) => {
      const seen: Array<{ body: ReqBody; headers: NodeHttp.IncomingHttpHeaders }> = [];
      let n = 0;
      const server = NodeHttp.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const body = JSON.parse(raw) as ReqBody;
          seen.push({ body, headers: req.headers });
          if (isSse) res.writeHead(200, { "content-type": "text/event-stream" });
          onReq(body, req, res, ++n);
        });
      });
      servers.push(server);
      server.listen(0, "127.0.0.1", () => {
        const a = server.address();
        resolve({
          url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}/v1/anthropic/v1/messages`,
          seen,
        });
      });
    });
  const startJson = (fn: (b: ReqBody, n: number) => { status: number; json: unknown }) =>
    start((b, _req, res, n) => {
      const r = fn(b, n);
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(JSON.stringify(r.json));
    });
  const ask = (
    url: string,
    models: string[],
    opts?: Partial<
      Pick<AuxRequestInput, "profile" | "system" | "maxTokens" | "rotateUntilSuccess">
    > & {
      policy?: AuxRequestInput["policyOverride"];
      content?: string;
    },
  ) =>
    completeAuxText(undefined, {
      profile: opts?.profile ?? "decision",
      messages: [{ role: "user", content: opts?.content ?? "ping" }],
      modelsOverride: models,
      ...(opts?.system ? { system: opts.system } : {}),
      ...(opts?.maxTokens ? { maxTokens: opts.maxTokens } : {}),
      ...(opts?.rotateUntilSuccess ? { rotateUntilSuccess: true } : {}),
      policyOverride: {
        endpoint: url,
        apiKey: "test",
        retryDelayMs: 20,
        perRequestTimeoutMs: 5000,
        totalTimeoutMs: 5000,
        ...opts?.policy,
      },
    });

  it("fails over immediately on 429, sends Claude Code headers, and bumps max_tokens for thinking models", async () => {
    const mock = await startJson((b) =>
      b.model === "m1"
        ? { status: 429, json: { error: "throttled" } }
        : okJson(`ok-from-${b.model}`),
    );
    expect(
      await ask(mock.url, ["m1", "m2"], {
        system: "Be concise.",
        maxTokens: 512,
        policy: { retryDelayMs: 50, thinkingModels: ["m2"] },
      }),
    ).toMatchObject({ text: "ok-from-m2", model: "m2" });
    const [m1, m2] = [
      mock.seen.find((c) => c.body.model === "m1"),
      mock.seen.find((c) => c.body.model === "m2"),
    ];
    expect(m2?.body).toMatchObject({
      max_tokens: 4096,
      system: [{ type: "text", text: "Be concise." }],
      messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    });
    expect(m2?.headers["user-agent"]).toContain("claude-cli/");
    expect(m2?.headers["anthropic-beta"]).toContain("claude-code-20250219");
    expect(m2?.headers).toMatchObject({ "x-app": "cli", "x-stainless-os": "Linux" });
    expect(m2?.headers["x-claude-code-session-id"]).toBeTruthy();
    if (m1) {
      expect(m1.headers["x-claude-code-session-id"]).toBe(m2?.headers["x-claude-code-session-id"]);
      expect([
        m1.headers["x-stainless-retry-count"],
        m2?.headers["x-stainless-retry-count"],
      ]).toEqual(["0", "1"]);
    }
  });

  it("retries after retryDelayMs when all models return 429 on first pass", async () => {
    const mock = await startJson((b, n) =>
      n <= 2 ? { status: 429, json: { error: "busy" } } : okJson(`recovered-${b.model}`),
    );
    const res = await ask(mock.url, ["a", "b"], {
      profile: "vision",
      policy: { retryDelayMs: 100 },
    });
    expect(res.attempts).toBe(3);
    expect(res.text).toMatch(/^recovered-/);
  });

  it("retries HTTP 429 indefinitely past totalTimeoutMs until a model succeeds", async () => {
    const mock = await startJson((b, n) =>
      n <= 5 ? { status: 429, json: { error: "rate_limited" } } : okJson(`ok-after-429-${b.model}`),
    );
    expect(
      await ask(mock.url, ["m1"], { policy: { retryDelayMs: 15, totalTimeoutMs: 25 } }),
    ).toMatchObject({
      attempts: 6,
      text: "ok-after-429-m1",
    });
  });

  it("sends stream: true and aggregates Anthropic SSE text_delta events", async () => {
    const mock = await start(
      (_b, _req, res) =>
        res.end(
          sse(
            { type: "content_block_start", content_block: { type: "text", text: "你好" } },
            textDelta("，世界"),
            {
              type: "message_stop",
            },
          ),
        ),
      true,
    );
    const res = await ask(mock.url, ["m1"], { content: "hi" });
    expect([mock.seen[0]?.body.stream, res.text]).toEqual([true, "你好，世界"]);
  });

  it("hot-reloads context-policy.json when modified", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-policy-"));
    tempDirs.push(dir);
    const file = NodePath.join(dir, CONTEXT_POLICY_FILENAME);
    NodeFS.writeFileSync(file, '{"context":{"tokenWarn":180000}}');
    expect(readContextPolicySync(dir).context.tokenWarn).toBe(180000);
    NodeFS.writeFileSync(file, '{"context":{"tokenWarn":210000}}');
    const nextSec = Math.floor(NodeFS.statSync(file).mtimeMs / 1000) + 5;
    NodeFS.utimesSync(file, nextSec, nextSec);
    expect(readContextPolicySync(dir).context.tokenWarn).toBe(210000);
  });

  it("extracts JSON objects from fenced or prose responses", () => {
    expect(extractJsonObject('```json\n{"decision":"wait","confidence":0.6}\n```')).toEqual({
      decision: "wait",
      confidence: 0.6,
    });
  });

  it("rotates across the entire model pool until success when rotateUntilSuccess is set", async () => {
    const mock = await startJson((b, n) =>
      n <= 6
        ? { status: n % 2 === 0 ? 500 : 429, json: { error: "busy" } }
        : okJson(`ok-${b.model}`),
    );
    const res = await ask(mock.url, ["m1", "m2", "m3", "m4", "m5"], {
      profile: "translation",
      rotateUntilSuccess: true,
      policy: { retryDelayMs: 10, totalTimeoutMs: 15 },
    });
    expect([res.attempts, new Set(mock.seen.map((c) => c.body.model)).size]).toEqual([7, 5]);
    expect(res.text).toMatch(/^ok-m\d$/);
  });

  it("aborts a stalled SSE stream on idle timeout and rotates to the next model", async () => {
    let closed = false;
    const mock = await start((b, req, res, n) => {
      if (n === 1) {
        res.write(sse({ type: "message_start" }));
        req.on("close", () => (closed = true));
      } else res.end(sse(textDelta(`ok-from-${b.model}`), { type: "message_stop" }));
    }, true);
    const res = await ask(mock.url, ["m1", "m2"], {
      policy: {
        streamIdleTimeoutMs: 80,
        streamFirstTextTimeoutMs: 500,
        streamTotalTimeoutMs: 2000,
      },
    });
    expect([
      mock.seen.length,
      mock.seen[0]?.body.model !== mock.seen[1]?.body.model,
      closed,
    ]).toEqual([2, true, true]);
    expect(res).toMatchObject({
      model: mock.seen[1]?.body.model,
      text: `ok-from-${mock.seen[1]?.body.model}`,
    });
  });

  it("aborts a thinking-only SSE stream on first-text timeout and rotates to the next model", async () => {
    const timers: Array<ReturnType<typeof setInterval>> = [];
    const mock = await start((b, _req, res, n) => {
      if (n === 1) {
        res.flushHeaders();
        // oxlint-disable-next-line effecttsgo/global-timers -- Mock SSE emitter timer in unit test.
        const t = setInterval(() => {
          if (res.writableEnded || res.destroyed) return clearInterval(t);
          res.write(
            sse({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "." } }),
          );
        }, 25);
        timers.push(t);
        res.on("close", () => clearInterval(t));
      } else res.end(sse(textDelta(`real-text-${b.model}`), { type: "message_stop" }));
    }, true);
    try {
      const res = await ask(mock.url, ["think-hang", "fast-ok"], {
        profile: "vision",
        content: "describe",
        policy: {
          streamIdleTimeoutMs: 500,
          streamFirstTextTimeoutMs: 120,
          streamTotalTimeoutMs: 2000,
        },
      });
      expect(mock.seen).toHaveLength(2);
      expect(res).toMatchObject({
        model: mock.seen[1]?.body.model,
        text: `real-text-${mock.seen[1]?.body.model}`,
      });
    } finally {
      for (const t of timers) clearInterval(t);
    }
  });

  it("rotates to the next model when the first model emits an SSE error or empty text", async () => {
    const mock = await start(
      (b, _req, res, n) =>
        res.end(
          n === 1
            ? sse({ type: "error", error: { message: "upstream reset" } })
            : n === 2
              ? sse({ type: "message_stop" })
              : sse(textDelta(`third-ok-${b.model}`), { type: "message_stop" }),
        ),
      true,
    );
    const res = await ask(mock.url, ["m1", "m2", "m3"]);
    expect([mock.seen.length, res.text]).toEqual([3, `third-ok-${mock.seen[2]?.body.model}`]);
  });
});

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-peek-image-test-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("PeekImageService", (it) => {
  const TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const imgBlock = (media_type: string, buf: Buffer) => ({
    type: "image",
    source: { type: "base64", media_type, data: buf.toString("base64") },
  });
  const mkPeek = (
    completeVision: NonNullable<
      NonNullable<Parameters<typeof PeekImageService.makeLayer>[0]>["completeVision"]
    >,
  ) => PeekImageService.makeLayer({ completeVision });

  it.effect("sends base64 image blocks and question through the vision profile", () =>
    Effect.gen(function* () {
      const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peek-img-" });
      const [pngPath, jpgPath] = [path.join(dir, "error.png"), path.join(dir, "second.jpg")];
      yield* fs.writeFile(pngPath, TINY_PNG);
      yield* fs.writeFile(jpgPath, TINY_JPEG);
      const calls: unknown[] = [];
      const res = yield* Effect.flatMap(PeekImageService.PeekImageService, (s) =>
        s.inspect({
          paths: [pngPath, jpgPath],
          question: "Extract the error message",
          model: "qwen3.8-max",
          maxTokens: 512,
        }),
      ).pipe(
        Effect.provide(
          mkPeek(async (_dir, i) => {
            calls.push({
              profile: i.profile,
              content: i.messages[0]?.content,
              maxTokens: i.maxTokens,
              modelsOverride: i.modelsOverride,
            });
            return { text: "Exit code 1: ECONNREFUSED", model: "qwen3.8-max", attempts: 1 };
          }),
        ),
      );
      expect(res).toMatchObject({
        answer: "Exit code 1: ECONNREFUSED",
        model: "qwen3.8-max",
        imageCount: 2,
      });
      expect(res.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(calls).toEqual([
        {
          profile: "vision",
          maxTokens: 512,
          modelsOverride: ["qwen3.8-max"],
          content: [
            { type: "text", text: "[Image 1: error.png]" },
            imgBlock("image/png", TINY_PNG),
            { type: "text", text: "[Image 2: second.jpg]" },
            imgBlock("image/jpeg", TINY_JPEG),
            { type: "text", text: "Extract the error message" },
          ],
        },
      ]);
    }),
  );

  it.effect("rejects relative paths, unsupported extensions, and non-image magic bytes", () =>
    Effect.gen(function* () {
      const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peek-invalid-" });
      const [textPath, spoofedPng] = [path.join(dir, "secret.txt"), path.join(dir, "spoofed.png")];
      yield* fs.writeFileString(textPath, "not an image");
      yield* fs.writeFileString(spoofedPng, "API_KEY=plain-text");
      const layer = mkPeek(async () => {
        throw new Error("should not reach vision pool");
      });
      for (const [target, needle] of [
        ["relative.png", "must be absolute"],
        [textPath, "Unsupported image file type"],
        [spoofedPng, "not a valid PNG, JPEG, WebP, or GIF"],
      ] as const) {
        const err = yield* Effect.flatMap(PeekImageService.PeekImageService, (s) =>
          s.inspect({ paths: [target], question: "read" }),
        ).pipe(Effect.provide(layer), Effect.flip);
        expect(err._tag).toBe("PeekImageValidationError");
        expect(err.message).toContain(needle);
      }
    }),
  );

  it.effect("exposes peek_image via MCP toolkit and returns fallback hint on pool failure", () =>
    Effect.gen(function* () {
      const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
      const pngPath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-peek-mcp-" }),
        "shot.png",
      );
      yield* fs.writeFile(pngPath, TINY_PNG);
      let failPool = false;
      const server = Context.get(
        yield* Layer.build(
          McpHttpServer.toolkitRegistration(VisionToolkit, VisionHandlers.layer).pipe(
            Layer.provide(
              mkPeek(async () => {
                if (failPool) throw new AuxModelError({ message: "Aux model pool timed out" });
                return { text: "OK from pool", model: "deepseek-v4.1-flash-1017", attempts: 1 };
              }),
            ),
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provideMerge(McpProviderSessions.layer),
          ),
        ),
        McpServer.McpServer,
      );
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
        getClient: Effect.die("unused"),
      });
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: C.EnvironmentId.make("env-peek-image-test"),
        requestNamespace: "session-peek-image-test",
        thread: {
          threadId: C.ThreadId.make("thread-peek-image-test"),
          providerSessionId: "session-peek-image-test",
          providerInstanceId: C.ProviderInstanceId.make("antigravity"),
        },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration"]),
      };
      const call = () =>
        server
          .callTool({
            name: "peek_image",
            arguments: { paths: [pngPath], question: "What is shown?" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const ok = yield* call();
      failPool = true;
      const err = yield* call();
      expect(ok.isError).not.toBe(true);
      expect(ok.structuredContent).toMatchObject({
        answer: "OK from pool",
        model: "deepseek-v4.1-flash-1017",
        imageCount: 1,
      });
      expect(err.isError).toBe(true);
      expect(err.content.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("\n")).toContain(
        "Fall back to native image reading",
      );
    }),
  );
});
