import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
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
import * as McpHttpServer from "../McpHttpServer.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "../PreviewAutomationBroker.ts";

const environmentId = EnvironmentId.make("environment-mcp-custom-test");
const environmentDescriptor = descriptorOf(environmentId, "MCP HTTP custom test");
const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentDescriptor.environmentId),
  getDescriptor: Effect.succeed(environmentDescriptor),
});

it.effect("hides preview and device tools from listing and tool_search without capability", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registryContext = yield* Layer.build(
        McpSessionRegistry.layer.pipe(
          Layer.provide(layerEnvironment),
          Layer.provide(NodeCrypto.layer),
        ),
      );
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const issueFor = (
        name: string,
        capabilities: ReadonlySet<McpInvocationContext.McpCapability>,
      ) =>
        registry
          .issue({
            threadId: ThreadId.make(`thread-${name}`),
            providerInstanceId: ProviderInstanceId.make("copilot"),
            capabilities,
          })
          .pipe(Effect.map((issued) => issued.config.authorizationHeader.slice("Bearer ".length)));

      const noPreviewToken = yield* issueFor("noPreview", new Set(["orchestration"]));
      const tool = (name: string, description: string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({ url: Schema.optional(Schema.String) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const CustomToolkit = Toolkit.make(
        tool("delegate_task", "Delegates a task."),
        tool("preview_open", "Opens a browser preview."),
        tool("device_list", "Lists devices."),
        tool("schedule_task", "Schedules a task."),
      );
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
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
          ).pipe(
            Layer.provideMerge(
              McpToolkitSupport.makeMcpTestBaseLayer({
                prefix: "t3-mcp-custom-cap-",
                name: "t3-mcp-custom-cap-",
                environmentDescriptor,
              }),
            ),
          ),
        ),
        Layer.provide(Layer.succeedContext(registryContext)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );

      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, exposure?: "deferred") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
          };
          const init = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpc = (method: string, params: object) =>
            httpClient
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
                Effect.flatMap((response) => response.text),
                Effect.map((text): unknown =>
                  text
                    .split("\n")
                    .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                    .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                    .find((message) => message.id === 2),
                ),
              );
          return {
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                  .map((listed) => listed.name)
                  .sort(),
              ),
            ),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.map(
                  (body) => body as { readonly result?: { readonly structuredContent?: unknown } },
                ),
              ),
          };
        });

      const direct = yield* session(noPreviewToken);
      expect(yield* direct.listed).toEqual(["delegate_task", "schedule_task"]);

      const deferred = yield* session(noPreviewToken, "deferred");
      expect(
        (yield* deferred.call("tool_search", { query: "browser" })).result?.structuredContent,
      ).toEqual({ tools: [] });
      expect(
        (yield* deferred.call("tool_search", { query: "device" })).result?.structuredContent,
      ).toEqual({ tools: [] });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
