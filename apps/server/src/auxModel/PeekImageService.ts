/**
 * Effect service backing the `peek_image` MCP tool: validates local images and queries the aux `vision` model pool.
 * Provided by `mcp/custom/McpHttpServerCustom.ts` and invoked via `mcp/toolkits/vision/handlers.ts`.
 * Enforces absolute paths, 20 MB cap, and magic-byte sniffing (PNG/JPEG/WebP/GIF) before base64 encoding to `AuxModelRouter.ts`.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { type AuxMessageContentBlock, completeAuxText } from "./AuxModelRouter.ts";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const SUPPORTED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

class PeekImageValidationError extends Schema.TaggedError<PeekImageValidationError>()(
  "PeekImageValidationError",
  { message: Schema.String },
) {}
class PeekImagePoolError extends Schema.TaggedError<PeekImagePoolError>()("PeekImagePoolError", {
  message: Schema.String,
}) {}
export type PeekImageError = PeekImageValidationError | PeekImagePoolError;

export class PeekImageService extends Context.Service<
  PeekImageService,
  {
    readonly inspect: (input: {
      readonly paths: ReadonlyArray<string>;
      readonly question: string;
      readonly model?: string | undefined;
      readonly maxTokens?: number | undefined;
    }) => Effect.Effect<
      {
        readonly answer: string;
        readonly model: string;
        readonly imageCount: number;
        readonly elapsedMs: number;
      },
      PeekImageError
    >;
  }
>()("t3/auxModel/PeekImageService") {}

const matchAt = (b: Uint8Array, sig: readonly number[], off = 0) =>
  b.length >= off + sig.length && sig.every((v, i) => b[off + i] === v);

// Sniff magic bytes rather than trusting extensions so corrupt or spoofed files fail before hitting the vision API.
function detectImageMime(b: Uint8Array): string | null {
  if (matchAt(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (matchAt(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (matchAt(b, [0x52, 0x49, 0x46, 0x46]) && matchAt(b, [0x57, 0x45, 0x42, 0x50], 8))
    return "image/webp";
  if (
    matchAt(b, [0x47, 0x49, 0x46, 0x38]) &&
    b.length >= 6 &&
    (b[4] === 0x37 || b[4] === 0x39) &&
    b[5] === 0x61
  )
    return "image/gif";
  return null;
}

const invalid = (message: string) => new PeekImageValidationError({ message });

export const makeLayer = (options?: { readonly completeVision?: typeof completeAuxText }) =>
  Layer.effect(
    PeekImageService,
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const completeVision = options?.completeVision ?? completeAuxText;

      const loadImage = Effect.fnUntraced(function* (rawPath: string) {
        const p = rawPath.trim();
        if (!path.isAbsolute(p)) return yield* invalid(`Image path must be absolute: ${rawPath}`);
        const ext = path.extname(p).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext))
          return yield* invalid(
            `Unsupported image file type (${ext || "none"}): ${p}. Supported: PNG, JPEG, WebP, GIF.`,
          );
        const info = yield* fs
          .stat(p)
          .pipe(Effect.mapError(() => invalid(`Image file not found or unreadable: ${p}`)));
        if (info.type !== "File") return yield* invalid(`Image path is not a file: ${p}`);
        const size = Number(info.size);
        if (size <= 0) return yield* invalid(`Image file is empty: ${p}`);
        if (size > MAX_IMAGE_BYTES)
          return yield* invalid(`Image exceeds 20 MB limit (${size} bytes): ${p}`);
        const bytes = yield* fs
          .readFile(p)
          .pipe(Effect.mapError(() => invalid(`Failed to read image file: ${p}`)));
        const mediaType = detectImageMime(bytes);
        if (!mediaType)
          return yield* invalid(`File is not a valid PNG, JPEG, WebP, or GIF image: ${p}`);
        return {
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: mediaType,
            data: Buffer.from(bytes).toString("base64"),
          },
        } satisfies AuxMessageContentBlock;
      });

      return PeekImageService.of({
        inspect: Effect.fn("PeekImageService.inspect")(function* (input) {
          const startedAt = yield* Clock.currentTimeMillis;
          const content: AuxMessageContentBlock[] = [];
          for (const [i, raw] of input.paths.entries()) {
            // Prefix multi-image batches with explicit index/filename labels so answers map cleanly back to each file.
            if (input.paths.length > 1)
              content.push({
                type: "text",
                text: `[Image ${i + 1}: ${path.basename(raw.trim())}]`,
              });
            content.push(yield* loadImage(raw));
          }
          content.push({ type: "text", text: input.question });
          const modelOverride = input.model?.trim();
          const result = yield* Effect.tryPromise({
            try: (signal) =>
              completeVision(stateDir, {
                profile: "vision",
                messages: [{ role: "user", content }],
                maxTokens: input.maxTokens ?? 2048,
                ...(modelOverride ? { modelsOverride: [modelOverride] } : {}),
                signal,
              }),
            catch: (e) =>
              new PeekImagePoolError({
                message: `${e instanceof Error ? e.message : String(e)} Fall back to native image reading.`,
              }),
          });
          return {
            answer: result.text,
            model: result.model,
            imageCount: input.paths.length,
            elapsedMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAt),
          };
        }),
      });
    }),
  );

export const layer = makeLayer();
