import * as Schema from "effect/Schema";
import { MessageId, ThreadId, TurnItemId } from "./baseSchemas.ts";

export function runtimeRequestAnswerTranslationId(requestId: string): MessageId {
  return MessageId.make(`runtime-request:${requestId}`);
}

export function approvalFeedbackTranslationId(requestId: string): MessageId {
  return MessageId.make(`approval-feedback:${requestId}`);
}

export function fileTranslationId(relativePath: string): MessageId {
  return MessageId.make(`file:${relativePath}`);
}

export interface TranslatedUserInputOption {
  readonly label: string;
  readonly description: string;
}

export interface TranslatedUserInputQuestion {
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<TranslatedUserInputOption>;
}

export type TranslatedUserInputAnswerValue = string | ReadonlyArray<string>;

export type ThreadTranslationPayload =
  | {
      readonly kind: "user_input_questions";
      readonly original: Readonly<Record<string, TranslatedUserInputQuestion>>;
      readonly translated?: Readonly<Record<string, TranslatedUserInputQuestion>>;
    }
  | {
      readonly kind: "user_input_answers";
      readonly original: Readonly<Record<string, TranslatedUserInputAnswerValue>>;
      readonly translated?: Readonly<Record<string, TranslatedUserInputAnswerValue>>;
      readonly feedbackOriginal?: string;
      readonly feedbackTranslated?: string;
    }
  | {
      readonly kind: "html_render";
      readonly originalAttachmentId: string;
      readonly originalTitle: string;
      readonly translatedAttachmentId?: string;
      readonly translatedTitle?: string;
    };

export function parseThreadTranslationPayload(
  raw: string | null | undefined,
): ThreadTranslationPayload | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || !("kind" in parsed)) return undefined;
    if (
      parsed.kind === "user_input_questions" ||
      parsed.kind === "user_input_answers" ||
      parsed.kind === "html_render"
    ) {
      return parsed as ThreadTranslationPayload;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function isClaudeTranslationInstance(
  instances: Readonly<Record<string, { readonly driver: string }>>,
  instanceId: string,
) {
  return (instances[instanceId]?.driver ?? instanceId) === "claudeAgent";
}

export const ThreadTranslationConfig = Schema.Struct({
  endpoint: Schema.String.check(Schema.isNonEmpty()),
  model: Schema.String.check(Schema.isNonEmpty()),
  apiKeyEnv: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  maxTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type ThreadTranslationConfig = typeof ThreadTranslationConfig.Type;

export const ThreadTranslationEntry = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["queued", "working", "retrying", "ready", "failed", "cancelled"]),
  delivery: Schema.NullOr(Schema.Literals(["pending", "dispatching", "sent", "rejected"])),
  original: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  payload: Schema.optionalKey(Schema.String),
  retryAt: Schema.optionalKey(Schema.Number),
  revision: Schema.Number,
});
export type ThreadTranslationEntry = typeof ThreadTranslationEntry.Type;

export const ThreadTranslationState = Schema.Struct({
  available: Schema.Boolean,
  enabled: Schema.Boolean,
  entries: Schema.Array(ThreadTranslationEntry),
});
export type ThreadTranslationState = typeof ThreadTranslationState.Type;

export const ThreadTranslationObserveInput = Schema.Struct({
  threadId: ThreadId,
  messageIds: Schema.Array(MessageId).check(Schema.isMaxLength(100)),
  itemIds: Schema.Array(TurnItemId).check(Schema.isMaxLength(100)),
});
export type ThreadTranslationObserveInput = typeof ThreadTranslationObserveInput.Type;

export const ThreadTranslationControl = Schema.Struct({
  threadId: ThreadId,
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("setEnabled"), enabled: Schema.Boolean }),
    Schema.Struct({ type: Schema.Literal("cancel"), messageId: MessageId }),
    Schema.Struct({ type: Schema.Literal("retry"), id: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("translateFile"),
      path: Schema.String.check(Schema.isNonEmpty()),
      content: Schema.String,
    }),
    Schema.Struct({
      type: Schema.Literal("removeFile"),
      path: Schema.String.check(Schema.isNonEmpty()),
    }),
  ]),
});
export type ThreadTranslationControl = typeof ThreadTranslationControl.Type;

export class ThreadTranslationError extends Schema.TaggedError<ThreadTranslationError>()(
  "ThreadTranslationError",
  { message: Schema.String },
) {}
