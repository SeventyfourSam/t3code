// oxlint-disable effecttsgo/node-builtin-import -- in-memory PassThrough streams stand in for the bridge's stdio
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { runAcpMcpStdioBridge } from "../AcpMcpStdioBridge.ts";

describe("AcpMcpStdioBridge", () => {
  it.effect(
    "forwards t3-tool-exposure header and list_changed SSE notifications when deferred",
    () =>
      Effect.gen(function* () {
        const input = new NodeStream.PassThrough();
        const written: Array<string> = [];
        const seenExposureHeaders: Array<string | null> = [];
        const bridge = runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          toolExposure: "deferred",
          input,
          output: {
            write: (chunk: string) => {
              written.push(chunk);
            },
          },
          fetchImplementation: async (_url, init) => {
            const request = new Request("http://127.0.0.1:1/mcp", init);
            seenExposureHeaders.push(request.headers.get("t3-tool-exposure"));
            const message = JSON.parse(String(init?.body ?? "{}")) as {
              id?: unknown;
              method?: string;
            };
            if (message.method === "initialize") {
              return Response.json(
                { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
                { headers: { "mcp-session-id": "session-deferred" } },
              );
            }
            const changed = {
              jsonrpc: "2.0",
              method: "notifications/tools/list_changed",
              params: {},
            };
            const reply = { jsonrpc: "2.0", id: message.id, result: { content: [] } };
            return new Response(
              `data: ${JSON.stringify(changed)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            );
          },
        });

        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
        );
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tool_search", arguments: { query: "preview" } } })}\n`,
        );
        input.end();

        yield* bridge;

        expect(seenExposureHeaders).toEqual(["deferred", "deferred"]);
        expect(written.map((line) => JSON.parse(line))).toEqual([
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
          { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} },
          { jsonrpc: "2.0", id: 2, result: { content: [] } },
        ]);
      }),
  );
});
