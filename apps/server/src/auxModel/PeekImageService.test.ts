import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { VisionToolkit } from "../mcp/toolkits/vision/tools.ts";
import * as VisionHandlers from "../mcp/toolkits/vision/handlers.ts";
import { AuxModelError } from "./AuxModelRouter.ts";
import * as PeekImageService from "./PeekImageService.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const TINY_JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const testClient = McpSchema.McpServerClient.of({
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

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-peek-image-test"),
  requestNamespace: "session-peek-image-test",
  thread: {
    threadId: ThreadId.make("thread-peek-image-test"),
    providerSessionId: "session-peek-image-test",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const baseLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-peek-image-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("sends base64 image blocks and question through the vision profile", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peek-img-" });
    const pngPath = path.join(dir, "error.png");
    const jpgPath = path.join(dir, "second.jpg");
    yield* fs.writeFile(pngPath, TINY_PNG);
    yield* fs.writeFile(jpgPath, TINY_JPEG_HEADER);

    const calls: Array<{
      readonly stateDir: string | undefined;
      readonly profile: string;
      readonly content: unknown;
      readonly maxTokens: number | undefined;
      readonly modelsOverride: ReadonlyArray<string> | undefined;
    }> = [];

    const serviceLayer = PeekImageService.makeLayer({
      completeVision: async (stateDir, input) => {
        calls.push({
          stateDir,
          profile: input.profile,
          content: input.messages[0]?.content,
          maxTokens: input.maxTokens,
          modelsOverride: input.modelsOverride,
        });
        return { text: "Exit code 1: ECONNREFUSED", model: "qwen3.8-max", attempts: 1 };
      },
    }).pipe(Layer.provide(baseLayer));

    const result = yield* Effect.flatMap(PeekImageService.PeekImageService, (service) =>
      service.inspect({
        paths: [pngPath, jpgPath],
        question: "Extract the error message",
        model: "qwen3.8-max",
        maxTokens: 512,
      }),
    ).pipe(Effect.provide(serviceLayer));

    expect(result).toMatchObject({
      answer: "Exit code 1: ECONNREFUSED",
      model: "qwen3.8-max",
      imageCount: 2,
    });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.profile).toBe("vision");
    expect(calls[0]?.maxTokens).toBe(512);
    expect(calls[0]?.modelsOverride).toEqual(["qwen3.8-max"]);
    expect(calls[0]?.content).toEqual([
      { type: "text", text: "[Image 1: error.png]" },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: TINY_PNG.toString("base64"),
        },
      },
      { type: "text", text: "[Image 2: second.jpg]" },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/jpeg",
          data: TINY_JPEG_HEADER.toString("base64"),
        },
      },
      { type: "text", text: "Extract the error message" },
    ]);
  }).pipe(Effect.provide(baseLayer)),
);

it.effect("rejects relative paths, unsupported extensions, and non-image magic bytes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peek-invalid-" });
    const textPath = path.join(dir, "secret.txt");
    const spoofedPng = path.join(dir, "spoofed.png");
    yield* fs.writeFileString(textPath, "not an image");
    yield* fs.writeFileString(spoofedPng, "API_KEY=plain-text");

    const serviceLayer = PeekImageService.makeLayer({
      completeVision: async () => {
        throw new Error("should not reach vision pool");
      },
    }).pipe(Layer.provide(baseLayer));

    const run = (paths: ReadonlyArray<string>) =>
      Effect.flatMap(PeekImageService.PeekImageService, (service) =>
        service.inspect({ paths, question: "read" }),
      ).pipe(Effect.provide(serviceLayer), Effect.flip);

    const relativeErr = yield* run(["relative.png"]);
    expect(relativeErr._tag).toBe("PeekImageValidationError");
    expect(relativeErr.message).toContain("must be absolute");

    const extErr = yield* run([textPath]);
    expect(extErr._tag).toBe("PeekImageValidationError");
    expect(extErr.message).toContain("Unsupported image file type");

    const magicErr = yield* run([spoofedPng]);
    expect(magicErr._tag).toBe("PeekImageValidationError");
    expect(magicErr.message).toContain("not a valid PNG, JPEG, WebP, or GIF");
  }).pipe(Effect.provide(baseLayer)),
);

it.effect("exposes peek_image via MCP toolkit and returns fallback hint on pool failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peek-mcp-" });
    const pngPath = path.join(dir, "shot.png");
    yield* fs.writeFile(pngPath, TINY_PNG);

    let failPool = false;
    const toolkitLayer = McpHttpServer.toolkitRegistration(
      VisionToolkit,
      VisionHandlers.layer,
    ).pipe(
      Layer.provide(
        PeekImageService.makeLayer({
          completeVision: async () => {
            if (failPool) {
              throw new AuxModelError({ message: "Aux model pool timed out" });
            }
            return { text: "OK from pool", model: "deepseek-v4.1-flash-1017", attempts: 1 };
          },
        }),
      ),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provide(baseLayer),
    );

    const { okResult, errResult } = yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const ok = yield* server
        .callTool({
          name: "peek_image",
          arguments: { paths: [pngPath], question: "What is shown?" },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
          Effect.provideService(McpSchema.McpServerClient, testClient),
        );

      failPool = true;
      const err = yield* server
        .callTool({
          name: "peek_image",
          arguments: { paths: [pngPath], question: "What is shown?" },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
          Effect.provideService(McpSchema.McpServerClient, testClient),
        );

      return { okResult: ok, errResult: err };
    }).pipe(Effect.provide(toolkitLayer));

    expect(okResult.isError).not.toBe(true);
    expect(okResult.structuredContent).toMatchObject({
      answer: "OK from pool",
      model: "deepseek-v4.1-flash-1017",
      imageCount: 1,
    });

    expect(errResult.isError).toBe(true);
    const errText = errResult.content
      .filter(
        (entry): entry is { readonly type: "text"; readonly text: string } => entry.type === "text",
      )
      .map((entry) => entry.text)
      .join("\n");
    expect(errText).toContain("Fall back to native image reading");
  }).pipe(Effect.provide(baseLayer)),
);
