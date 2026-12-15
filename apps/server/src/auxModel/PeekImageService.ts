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
const DEFAULT_MAX_TOKENS = 2048;
const SUPPORTED_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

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

const startsWithBytes = (bytes: Uint8Array, prefix: ReadonlyArray<number>, offset = 0) =>
  bytes.length >= offset + prefix.length && prefix.every((b, i) => bytes[offset + i] === b);

function detectImageMime(bytes: Uint8Array): string | null {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  if (
    startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38]) &&
    bytes.length >= 6 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

const invalid = (message: string) => new PeekImageValidationError({ message });

export const makeLayer = (options?: { readonly completeVision?: typeof completeAuxText }) =>
  Layer.effect(
    PeekImageService,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const completeVision = options?.completeVision ?? completeAuxText;

      const loadImageBlock = Effect.fn("PeekImageService.loadImageBlock")(function* (
        rawPath: string,
      ) {
        const trimmed = rawPath.trim();
        if (!path.isAbsolute(trimmed))
          return yield* invalid(`Image path must be absolute: ${rawPath}`);
        const ext = path.extname(trimmed).toLowerCase();
        if (!SUPPORTED_EXTENSIONS.has(ext)) {
          return yield* invalid(
            `Unsupported image file type (${ext || "none"}): ${trimmed}. Supported: PNG, JPEG, WebP, GIF.`,
          );
        }
        const info = yield* fs
          .stat(trimmed)
          .pipe(Effect.mapError(() => invalid(`Image file not found or unreadable: ${trimmed}`)));
        if (info.type !== "File") return yield* invalid(`Image path is not a file: ${trimmed}`);
        const size = Number(info.size);
        if (size <= 0) return yield* invalid(`Image file is empty: ${trimmed}`);
        if (size > MAX_IMAGE_BYTES) {
          return yield* invalid(`Image exceeds 20 MB limit (${size} bytes): ${trimmed}`);
        }
        const bytes = yield* fs
          .readFile(trimmed)
          .pipe(Effect.mapError(() => invalid(`Failed to read image file: ${trimmed}`)));
        const mediaType = detectImageMime(bytes);
        if (mediaType === null) {
          return yield* invalid(`File is not a valid PNG, JPEG, WebP, or GIF image: ${trimmed}`);
        }
        return {
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: mediaType,
            data: Buffer.from(bytes).toString("base64"),
          },
        } satisfies AuxMessageContentBlock;
      });

      const inspect = Effect.fn("PeekImageService.inspect")(function* (input: {
        readonly paths: ReadonlyArray<string>;
        readonly question: string;
        readonly model?: string | undefined;
        readonly maxTokens?: number | undefined;
      }) {
        const startedAt = yield* Clock.currentTimeMillis;
        const content: Array<AuxMessageContentBlock> = [];
        for (const [index, rawPath] of input.paths.entries()) {
          if (input.paths.length > 1) {
            content.push({
              type: "text",
              text: `[Image ${index + 1}: ${path.basename(rawPath.trim())}]`,
            });
          }
          content.push(yield* loadImageBlock(rawPath));
        }
        content.push({ type: "text", text: input.question });

        const trimmedModel = input.model?.trim();
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            completeVision(config.stateDir, {
              profile: "vision",
              messages: [{ role: "user", content }],
              maxTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
              ...(trimmedModel ? { modelsOverride: [trimmedModel] } : {}),
              signal,
            }),
          catch: (error) =>
            new PeekImagePoolError({
              message: `${error instanceof Error ? error.message : String(error)} Fall back to native image reading.`,
            }),
        });

        const finishedAt = yield* Clock.currentTimeMillis;
        return {
          answer: result.text,
          model: result.model,
          imageCount: input.paths.length,
          elapsedMs: Math.max(0, finishedAt - startedAt),
        };
      });

      return PeekImageService.of({ inspect });
    }),
  );

export const layer = makeLayer();
