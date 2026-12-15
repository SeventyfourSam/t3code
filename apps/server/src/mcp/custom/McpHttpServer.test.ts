// oxlint-disable effecttsgo/node-builtin-import -- in-memory PassThrough streams stand in for the bridge's stdio
import * as NodeStream from "node:stream";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as C from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { runAcpMcpStdioBridge } from "../AcpMcpStdioBridge.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "../PreviewAutomationBroker.ts";

const envDesc = descriptorOf(
  C.EnvironmentId.make("environment-mcp-custom-test"),
  "MCP HTTP custom test",
);

it.effect("hides preview and device tools from listing and tool_search without capability", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const regCtx = yield* Layer.build(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(envDesc.environmentId),
              getDescriptor: Effect.succeed(envDesc),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        ),
      );
      const token = (yield* Context.get(regCtx, McpSessionRegistry.McpSessionRegistry).issue({
        threadId: C.ThreadId.make("thread-noPreview"),
        providerInstanceId: C.ProviderInstanceId.make("copilot"),
        capabilities: new Set(["orchestration"]),
      })).config.authorizationHeader.slice("Bearer ".length);

      const mkTool = (name: string, description: string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({ url: Schema.optional(Schema.String) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: C.OrchestratorMcpFailure,
          failureMode: "return",
        });
      const CustomToolkit = Toolkit.make(
        mkTool("delegate_task", "Delegates a task."),
        mkTool("preview_open", "Opens a browser preview."),
        mkTool("device_list", "Lists devices."),
        mkTool("schedule_task", "Schedules a task."),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const base = McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-mcp-custom-cap-",
        name: "t3-mcp-custom-cap-",
        environmentDescriptor: envDesc,
      });
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            CustomToolkit,
            McpToolAccess.toLayer(CustomToolkit, {
              delegate_task: reads,
              preview_open: reads,
              device_list: reads,
              schedule_task: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            OrchestratorMcpService.layer,
            PreviewManager.layer,
            PreviewAutomationBroker.layer,
            DocumentText.layer,
          ).pipe(Layer.provideMerge(base)),
        ),
        Layer.provide(Layer.succeedContext(regCtx)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );

      const http = yield* HttpClient.HttpClient;
      const openSession = (exposure?: "deferred") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure ? { "t3-tool-exposure": exposure } : {}),
          };
          const init = yield* http.post("/mcp", {
            headers,
            body: HttpBody.text(
              '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}',
              "application/json",
            ),
          });
          const rpc = (method: string, params: object) =>
            http
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": init.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(
                Effect.flatMap((r) => r.text),
                Effect.map((t): unknown =>
                  t
                    .split("\n")
                    .filter((l) => l.startsWith("data: ") || l.startsWith("{"))
                    .map((l) => JSON.parse(l.replace(/^data: /u, "")) as { id?: number })
                    .find((m) => m.id === 2),
                ),
              );
          return {
            listed: rpc("tools/list", {}).pipe(
              Effect.map((b) =>
                (b as { result: { tools: Array<{ name: string }> } }).result.tools
                  .map((t) => t.name)
                  .sort(),
              ),
            ),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map(
                  (b) =>
                    (b as { result?: { structuredContent?: unknown } }).result?.structuredContent,
                ),
              ),
          };
        });

      expect(yield* (yield* openSession()).listed).toEqual(["delegate_task", "schedule_task"]);
      const deferred = yield* openSession("deferred");
      expect(yield* deferred.call("tool_search", { query: "browser" })).toEqual({ tools: [] });
      expect(yield* deferred.call("tool_search", { query: "device" })).toEqual({ tools: [] });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("forwards t3-tool-exposure header and list_changed SSE notifications when deferred", () =>
  Effect.gen(function* () {
    const input = new NodeStream.PassThrough();
    const written: string[] = [];
    const seenHeaders: Array<string | null> = [];
    const bridge = runAcpMcpStdioBridge({
      endpoint: "http://127.0.0.1:1/mcp",
      authorization: "Bearer bridge-test",
      toolExposure: "deferred",
      input,
      output: { write: (c: string) => void written.push(c) },
      fetchImplementation: async (_url, init) => {
        seenHeaders.push(
          new Request("http://127.0.0.1:1/mcp", init).headers.get("t3-tool-exposure"),
        );
        const msg = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method?: string };
        if (msg.method === "initialize")
          return Response.json(
            { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": "session-deferred" } },
          );
        const changed = { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} };
        const reply = { jsonrpc: "2.0", id: msg.id, result: { content: [] } };
        return new Response(
          `data: ${JSON.stringify(changed)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
    input.write(
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tool_search","arguments":{"query":"preview"}}}\n',
    );
    input.end();
    yield* bridge;
    expect(seenHeaders).toEqual(["deferred", "deferred"]);
    expect(written.map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} },
      { jsonrpc: "2.0", id: 2, result: { content: [] } },
    ]);
  }),
);
