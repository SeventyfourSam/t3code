/**
 * Contracts and deterministic ID helpers for Claude thread/file auto-translation. Re-exported from
 * `index.ts`, wired into `settings.ts` and `custom/rpcCustom.ts`, and consumed by
 * `apps/server/src/translation/ThreadTranslation.ts` plus web/mobile translation hooks.
 */
import * as Schema from "effect/Schema";
import { MessageId, ThreadId, TurnItemId } from "./baseSchemas.ts";
import * as D from "./custom/schemaDsl.ts";

// Namespaced `MessageId` keys share one SQLite translation table across messages, user-input
// answers, approval feedback, and workspace file previews without ID collisions.
const makeId =
  (prefix: string) =>
  (v: string): MessageId =>
    MessageId.make(`${prefix}:${v}`);
export const runtimeRequestAnswerTranslationId = makeId("runtime-request");
export const approvalFeedbackTranslationId = makeId("approval-feedback");
export const fileTranslationId = makeId("file");

export type TranslatedUserInputOption = { readonly label: string; readonly description: string };
export type TranslatedUserInputQuestion = {
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<TranslatedUserInputOption>;
};
export type TranslatedUserInputAnswerValue = string | ReadonlyArray<string>;

type TranslationMap<K extends string, V> = {
  readonly kind: K;
  readonly original: Readonly<Record<string, V>>;
  readonly translated?: Readonly<Record<string, V>>;
};
export type ThreadTranslationPayload =
  | TranslationMap<"user_input_questions", TranslatedUserInputQuestion>
  | (TranslationMap<"user_input_answers", TranslatedUserInputAnswerValue> & {
      readonly feedbackOriginal?: string;
      readonly feedbackTranslated?: string;
    })
  | {
      readonly kind: "html_render";
      readonly originalAttachmentId: string;
      readonly originalTitle: string;
      readonly translatedAttachmentId?: string;
      readonly translatedTitle?: string;
    };

const PAYLOAD_KINDS = new Set(["user_input_questions", "user_input_answers", "html_render"]);

export function parseThreadTranslationPayload(
  raw?: string | null,
): ThreadTranslationPayload | undefined {
  if (!raw) return undefined;
  try {
    const p = JSON.parse(raw) as { kind?: unknown } | null;
    if (p && typeof p === "object" && typeof p.kind === "string" && PAYLOAD_KINDS.has(p.kind)) {
      return p as ThreadTranslationPayload;
    }
  } catch {}
  return undefined;
}

// Auto-translation is scoped to `claudeAgent`; falls back to matching raw `instanceId` when
// server instance metadata has not loaded yet.
export const isClaudeTranslationInstance = (
  instances: Readonly<Record<string, { readonly driver: string }>>,
  instanceId: string,
) => (instances[instanceId]?.driver ?? instanceId) === "claudeAgent";

const NonEmpty = D.Str.check(Schema.isNonEmpty());
const act = <const T extends string, F extends Schema.Struct.Fields>(type: T, fields: F) =>
  D.S({ type: Schema.Literal(type), ...fields });

export const ThreadTranslationConfig = D.S({
  ...D.f(NonEmpty, "endpoint model"),
  apiKeyEnv: D.optKey(NonEmpty),
  maxTokens: D.optKey(D.Int.check(Schema.isGreaterThan(0))),
});
export type ThreadTranslationConfig = typeof ThreadTranslationConfig.Type;
export const ThreadTranslationEntry = D.S({
  id: D.Str,
  status: D.lit("queued working retrying ready failed cancelled"),
  delivery: D.nul(D.lit("pending dispatching sent rejected")),
  ...D.f(D.optKey(D.Str), "original text payload"),
  retryAt: D.optKey(D.Num),
  revision: D.Num,
});
export type ThreadTranslationEntry = typeof ThreadTranslationEntry.Type;
export const ThreadTranslationState = D.S({
  ...D.f(D.Bool, "available enabled"),
  entries: D.arr(ThreadTranslationEntry),
});
export type ThreadTranslationState = typeof ThreadTranslationState.Type;
// Caps observed message and item IDs per stream subscription to bound server snapshot fan-out.
export const ThreadTranslationObserveInput = D.S({
  threadId: ThreadId,
  messageIds: D.arr(MessageId).check(Schema.isMaxLength(100)),
  itemIds: D.arr(TurnItemId).check(Schema.isMaxLength(100)),
});
export type ThreadTranslationObserveInput = typeof ThreadTranslationObserveInput.Type;
export const ThreadTranslationControl = D.S({
  threadId: ThreadId,
  action: Schema.Union([
    act("setEnabled", { enabled: D.Bool }),
    act("cancel", { messageId: MessageId }),
    act("retry", { id: D.Str }),
    act("translateFile", { path: NonEmpty, content: D.Str }),
    act("removeFile", { path: NonEmpty }),
  ]),
});
export type ThreadTranslationControl = typeof ThreadTranslationControl.Type;
export class ThreadTranslationError extends Schema.TaggedError<ThreadTranslationError>()(
  "ThreadTranslationError",
  { message: D.Str },
) {}
