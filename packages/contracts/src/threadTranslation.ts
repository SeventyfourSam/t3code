import * as Schema from "effect/Schema";
import { MessageId, ThreadId, TurnItemId } from "./baseSchemas.ts";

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
  ]),
});
export type ThreadTranslationControl = typeof ThreadTranslationControl.Type;

export class ThreadTranslationError extends Schema.TaggedError<ThreadTranslationError>()(
  "ThreadTranslationError",
  { message: Schema.String },
) {}
