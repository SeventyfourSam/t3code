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

const SUPPORTED_EXTENSIONS: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

class PeekImageValidationError extends Schema.TaggedError<PeekImageValidationError>()(
  "PeekImageValidationError",
  {
    message: Schema.String,
  },
) {}

class PeekImagePoolError extends Schema.TaggedError<PeekImagePoolError>()("PeekImagePoolError", {
  message: Schema.String,
}) {}

export type PeekImageError = PeekImageValidationError | PeekImagePoolError;

interface PeekImageInput {
  readonly paths: ReadonlyArray<string>;
  readonly question: string;
  readonly model?: string | undefined;
  readonly maxTokens?: number | undefined;
}

interface PeekImageResult {
  readonly answer: string;
  readonly model: string;
  readonly imageCount: number;
  readonly elapsedMs: number;
}

interface PeekImageServiceShape {
  readonly inspect: (input: PeekImageInput) => Effect.Effect<PeekImageResult, PeekImageError>;
}

export class PeekImageService extends Context.Service<PeekImageService, PeekImageServiceShape>()(
  "t3/auxModel/PeekImageService",
) {}

function detectImageMimeFromMagicBytes(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

interface PeekImageServiceOptions {
  readonly completeVision?: typeof completeAuxText;
}

export const makeLayer = (options?: PeekImageServiceOptions) =>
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
        if (!path.isAbsolute(trimmed)) {
          return yield* new PeekImageValidationError({
            message: `Image path must be absolute: ${rawPath}`,
          });
        }
        const extension = path.extname(trimmed).toLowerCase();
        if (!Object.hasOwn(SUPPORTED_EXTENSIONS, extension)) {
          return yield* new PeekImageValidationError({
            message: `Unsupported image file type (${extension || "none"}): ${trimmed}. Supported: PNG, JPEG, WebP, GIF.`,
          });
        }
        const info = yield* fs.stat(trimmed).pipe(
          Effect.mapError(
            () =>
              new PeekImageValidationError({
                message: `Image file not found or unreadable: ${trimmed}`,
              }),
          ),
        );
        if (info.type !== "File") {
          return yield* new PeekImageValidationError({
            message: `Image path is not a file: ${trimmed}`,
          });
        }
        const size = Number(info.size);
        if (size <= 0) {
          return yield* new PeekImageValidationError({
            message: `Image file is empty: ${trimmed}`,
          });
        }
        if (size > MAX_IMAGE_BYTES) {
          return yield* new PeekImageValidationError({
            message: `Image exceeds 20 MB limit (${size} bytes): ${trimmed}`,
          });
        }
        const bytes = yield* fs.readFile(trimmed).pipe(
          Effect.mapError(
            () =>
              new PeekImageValidationError({
                message: `Failed to read image file: ${trimmed}`,
              }),
          ),
        );
        const mediaType = detectImageMimeFromMagicBytes(bytes);
        if (mediaType === null) {
          return yield* new PeekImageValidationError({
            message: `File is not a valid PNG, JPEG, WebP, or GIF image: ${trimmed}`,
          });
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

      const inspect = Effect.fn("PeekImageService.inspect")(function* (input: PeekImageInput) {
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
        } satisfies PeekImageResult;
      });

      return PeekImageService.of({ inspect });
    }),
  );

export const layer = makeLayer();
