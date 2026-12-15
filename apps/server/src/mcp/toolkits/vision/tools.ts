/**
 * Effect AI MCP tool schema for `peek_image` (read-only local image inspection via the aux vision model pool).
 * Registered into `mcp/McpHttpServer.ts` through `mcp/custom/McpHttpServerCustom.ts` and handled in `handlers.ts`.
 * Hidden from outside MCP clients via `McpInvocationContext.hiddenFromOutsideClients` and marked always-load for Claude Code.
 */
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as PeekImageService from "../../../auxModel/PeekImageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PeekImageTool = Tool.make("peek_image", {
  description:
    "Inspect local image files through the auxiliary vision model pool without loading raw images into your main context. Use for OCR, error screenshots, or batch-triaging 5+ images; never pre-scan before native image reading. Use native image reading directly for geometry, UI layout, or visual diffs.",
  parameters: Schema.Struct({
    paths: Schema.Array(Schema.String.check(Schema.isMinLength(1)))
      .check(Schema.isMinLength(1), Schema.isMaxLength(20))
      .annotate({
        description:
          "Absolute paths to local image files (PNG, JPEG, WebP, or GIF; max 20 MB each).",
      }),
    question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8_000)).annotate({
      description: "Specific question or extraction task for the vision model.",
    }),
    model: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
        description: "Optional vision model override.",
      }),
    ),
    maxTokens: Schema.optional(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(64),
        Schema.isLessThanOrEqualTo(8_192),
      ).annotate({
        description: "Optional max response tokens (default 2048).",
      }),
    ),
  }),
  success: Schema.Struct({
    answer: Schema.String,
    model: Schema.String,
    imageCount: Schema.Int,
    elapsedMs: Schema.Int,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, PeekImageService.PeekImageService],
})
  .annotate(Tool.Title, "Inspect images")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools behind ToolSearch; load peek_image up front without global CLAUDE.md rules.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const VisionToolkit = Toolkit.make(PeekImageTool);
