/**
 * MCP HTTP server customizations: wires `VisionToolkit` (`peek_image`) and filters `device_`/`preview_` tools by thread capabilities.
 * Hooked from `mcp/McpHttpServer.ts` for toolkit registration, `tools/list` filtering, and tool-call capability gating.
 * Re-exports `VisionToolkit`, `VisionHandlersLayer`, and `provideVisionToolkit` backed by `PeekImageService.layer`.
 */
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as PeekImageService from "../../auxModel/PeekImageService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as VisionHandlers from "../toolkits/vision/handlers.ts";
import { VisionToolkit } from "../toolkits/vision/tools.ts";

const isPreviewTool = (name: string) =>
  name.startsWith("preview_") || name === "t3_preview_list" || name === "t3_preview_close";

export const isListedForCapabilities = (
  scope: McpInvocationContext.McpInvocationScope | undefined,
  toolName: string,
): boolean => {
  if (scope?.thread === undefined) return true;
  if (toolName.startsWith("device_") && !scope.capabilities.has("device")) return false;
  if (isPreviewTool(toolName) && !scope.capabilities.has("preview")) return false;
  return true;
};

// Reads `McpInvocationContext` from the active fiber so synchronous tool-list filtering hides unavailable `device_`/`preview_` tools.
export const isCurrentFiberListedForCapabilities = (toolName: string): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return isListedForCapabilities(scope, toolName);
};

export { VisionToolkit };
export const VisionHandlersLayer = VisionHandlers.layer;
export const provideVisionToolkit = Layer.provide(PeekImageService.layer);
