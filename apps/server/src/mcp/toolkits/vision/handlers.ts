/**
 * MCP handler layer executing `peek_image` calls against `PeekImageService.inspect`.
 * Wired into `mcp/McpHttpServer.ts` via `mcp/custom/McpHttpServerCustom.ts` (`VisionHandlersLayer`).
 * Enforces caller read access via `McpToolAccess.readsAsCaller` and maps validation vs. pool errors to `OrchestratorMcpFailure`.
 */
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as PeekImageService from "../../../auxModel/PeekImageService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { VisionToolkit } from "./tools.ts";

const toFailure = (error: PeekImageService.PeekImageError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "PeekImageValidationError" ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const handlers = {
  peek_image: McpToolAccess.readsAsCaller((input) =>
    Effect.flatMap(PeekImageService.PeekImageService, (service) =>
      service.inspect(input).pipe(Effect.mapError(toFailure)),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof VisionToolkit.tools>;

export const layer = McpToolAccess.toLayer(VisionToolkit, handlers);
