// @effect-diagnostics globalTimers:off globalDate:off -- Plain async HTTP failover helper shared across non-Effect translation and Effect callers.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generates Claude Code session UUID headers outside Effect.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import {
  type AuxModelPolicy,
  type AuxModelProfile,
  readContextPolicySync,
} from "./ContextPolicy.ts";

export class AuxModelError extends Schema.TaggedError<AuxModelError>()("AuxModelError", {
  message: Schema.String,
}) {}
export const isAuxModelError = Schema.is(AuxModelError);

export interface AuxMessageContentBlock {
  readonly type: "text" | "image";
  readonly text?: string;
  readonly source?: {
    readonly type: "base64";
    readonly media_type: string;
    readonly data: string;
  };
}

export interface AuxRequestInput {
  readonly profile: AuxModelProfile;
  readonly system?: string;
  readonly messages: ReadonlyArray<{
    readonly role: "user" | "assistant";
    readonly content: string | ReadonlyArray<AuxMessageContentBlock>;
  }>;
  readonly maxTokens?: number;
  readonly stream?: boolean;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly policyOverride?: Partial<AuxModelPolicy>;
  readonly modelsOverride?: ReadonlyArray<string>;
  /** Rotate through every configured model on any failure until success or abort. */
  readonly rotateUntilSuccess?: boolean;
}

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const MAX_RATE_LIMIT_BACKOFF_MS = 5_000;

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.round(seconds * 1_000));
  }
  const parsedDate = Date.parse(headerValue);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, delta);
  }
  return null;
}

// Per-profile round-robin cursor so concurrent requests distribute across independent model buckets.
const cursors = new Map<string, number>();

function pickOrderedModels(
  profileKey: string,
  models: ReadonlyArray<string>,
  fullRotation = false,
): ReadonlyArray<string> {
  if (models.length <= 1) return models;
  if (fullRotation) {
    const offset = (cursors.get(profileKey) ?? 0) % models.length;
    cursors.set(profileKey, (offset + 1) % models.length);
    return [...models.slice(offset), ...models.slice(0, offset)];
  }
  // Keep top-tier priority intact on first pass while spreading concurrent load across the leading tier.
  const spreadWidth = Math.min(3, models.length);
  const offset = (cursors.get(profileKey) ?? 0) % spreadWidth;
  cursors.set(profileKey, offset + 1);
  const head = [...models.slice(offset, spreadWidth), ...models.slice(0, offset)];
  return [...head, ...models.slice(spreadWidth)];
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function validateEndpoint(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AuxModelError({ message: `Invalid aux model endpoint: ${rawUrl}` });
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new AuxModelError({
      message: "Aux model endpoint must be an HTTP or HTTPS URL without embedded credentials.",
    });
  }
  return url;
}

function resolvePolicy(
  stateDir: string | undefined,
  override?: Partial<AuxModelPolicy>,
): AuxModelPolicy {
  const base = readContextPolicySync(stateDir).auxModel;
  if (!override) return base;
  return {
    ...base,
    ...override,
    profiles: override.profiles ?? base.profiles,
    thinkingModels: override.thinkingModels ?? base.thinkingModels,
    headers: override.headers ? { ...base.headers, ...override.headers } : base.headers,
  };
}

/**
 * Unified multi-model Anthropic Messages client for decision, vision, and translation workloads.
 * Fails over immediately across models on 429/5xx with no long cooldown, and retries another pass
 * after `retryDelayMs` (default 1s) until `totalTimeoutMs` or `signal` aborts.
 */
export async function requestAuxMessages(
  stateDir: string | undefined,
  input: AuxRequestInput,
): Promise<{ readonly response: Response; readonly model: string; readonly attempts: number }> {
  const policy = resolvePolicy(stateDir, input.policyOverride);
  const endpoint = validateEndpoint(policy.endpoint);
  const configuredModels = input.modelsOverride ?? policy.profiles[input.profile];
  if (configuredModels.length === 0) {
    throw new AuxModelError({
      message: `No models configured for aux profile "${input.profile}".`,
    });
  }
  const thinkingSet = new Set(policy.thinkingModels);
  const sessionId = input.sessionId ?? NodeCrypto.randomUUID();
  const normalizedMessages = input.messages.map((message) => ({
    role: message.role,
    content:
      typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content,
  }));
  const rotateUntilSuccess = input.rotateUntilSuccess === true;
  let deadline = Date.now() + policy.totalTimeoutMs;
  let attempts = 0;
  let consecutiveRateLimitPasses = 0;
  let lastError = "no response";

  while (true) {
    if (input.signal?.aborted) {
      throw new AuxModelError({ message: "Aux model request was aborted." });
    }
    const ordered = pickOrderedModels(input.profile, configuredModels, rotateUntilSuccess);
    let anyRetryable = false;
    let sawRateLimit = false;
    let retryAfterHintMs: number | null = null;

    for (const model of ordered) {
      const remainingMs = deadline - Date.now();
      // Only enforce totalTimeoutMs when not rotating indefinitely or actively retrying 429 rate limits.
      if (
        !rotateUntilSuccess &&
        !sawRateLimit &&
        consecutiveRateLimitPasses === 0 &&
        remainingMs <= 0
      ) {
        throw new AuxModelError({
          message: `Aux model pool timed out after ${attempts} attempt(s): ${lastError}`,
        });
      }
      const retryCount = attempts;
      attempts += 1;
      const requestedMax = input.maxTokens ?? 2048;
      const maxTokens = thinkingSet.has(model) ? Math.max(requestedMax, 4096) : requestedMax;
      const perTimeout =
        rotateUntilSuccess || sawRateLimit || consecutiveRateLimitPasses > 0
          ? policy.perRequestTimeoutMs
          : Math.min(Math.max(1, remainingMs), policy.perRequestTimeoutMs);
      // @effect-diagnostics-next-line abortControllerInEffect:off -- Connect-only timeout cleared once SSE headers arrive.
      const attemptController = new AbortController();
      const onOuterAbort = () => attemptController.abort(input.signal?.reason);
      if (input.signal) {
        if (input.signal.aborted) {
          throw new AuxModelError({ message: "Aux model request was aborted." });
        }
        input.signal.addEventListener("abort", onOuterAbort, { once: true });
      }
      const timeoutHandle = setTimeout(() => {
        attemptController.abort(new DOMException("The request timed out.", "TimeoutError"));
      }, perTimeout);

      try {
        // @effect-diagnostics-next-line globalFetch:off -- Consumes streaming/non-streaming response bodies with AbortSignal.
        const response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal: attemptController.signal,
          headers: {
            ...policy.headers,
            "x-stainless-retry-count": String(retryCount),
            "x-claude-code-session-id": sessionId,
            ...(policy.apiKey ? { "x-api-key": policy.apiKey } : {}),
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            ...(input.stream ? { stream: true } : {}),
            ...(input.system ? { system: [{ type: "text", text: input.system }] } : {}),
            messages: normalizedMessages,
          }),
        });

        if (response.ok) {
          if (input.stream) {
            clearTimeout(timeoutHandle);
          }
          if (rotateUntilSuccess && configuredModels.length > 1) {
            const idx = configuredModels.indexOf(model);
            if (idx >= 0) cursors.set(input.profile, (idx + 1) % configuredModels.length);
          }
          return { response, model, attempts };
        }
        clearTimeout(timeoutHandle);
        input.signal?.removeEventListener("abort", onOuterAbort);

        const retryAfter =
          response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : null;
        await response.body?.cancel();
        lastError = `${model} HTTP ${response.status}`;
        if (response.status === 429) {
          sawRateLimit = true;
          anyRetryable = true;
          if (retryAfter !== null) {
            retryAfterHintMs =
              retryAfterHintMs === null ? retryAfter : Math.min(retryAfterHintMs, retryAfter);
          }
        } else if (RETRYABLE_HTTP_STATUS.has(response.status)) {
          anyRetryable = true;
        }
        // On non-retryable 4xx (e.g. model does not support images), skip this model and try next.
      } catch (error) {
        clearTimeout(timeoutHandle);
        input.signal?.removeEventListener("abort", onOuterAbort);
        if (input.signal?.aborted) {
          throw new AuxModelError({ message: "Aux model request was aborted." });
        }
        anyRetryable = true;
        lastError = `${model}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    if (!anyRetryable && !rotateUntilSuccess) {
      throw new AuxModelError({
        message: `Aux model pool failed after ${attempts} attempt(s): ${lastError}`,
      });
    }

    if (rotateUntilSuccess) {
      deadline = Date.now() + policy.totalTimeoutMs;
      const sleepMs = Math.max(10, policy.retryDelayMs);
      await sleepAbortable(sleepMs, input.signal);
      continue;
    }

    if (sawRateLimit) {
      // Retry HTTP 429 rate limits indefinitely until success or explicit AbortSignal cancellation.
      consecutiveRateLimitPasses += 1;
      deadline = Date.now() + policy.totalTimeoutMs;
      const baseDelay = Math.max(10, policy.retryDelayMs);
      const backoffMs = Math.min(
        MAX_RATE_LIMIT_BACKOFF_MS,
        Math.round(baseDelay * Math.min(5, consecutiveRateLimitPasses)),
      );
      const sleepMs = retryAfterHintMs !== null ? Math.max(baseDelay, retryAfterHintMs) : backoffMs;
      await sleepAbortable(sleepMs, input.signal);
      continue;
    }

    consecutiveRateLimitPasses = 0;
    const sleepMs = Math.min(policy.retryDelayMs, deadline - Date.now());
    if (sleepMs <= 0) {
      throw new AuxModelError({
        message: `Aux model pool timed out after ${attempts} attempt(s): ${lastError}`,
      });
    }
    await sleepAbortable(sleepMs, input.signal);
  }
}

async function readAnthropicSseText(
  body: ReadableStream<Uint8Array>,
  model: string,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let output = "";

  const consumeLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let event: {
      readonly type?: string;
      readonly error?: { readonly message?: string };
      readonly content_block?: { readonly type?: string; readonly text?: string };
      readonly delta?: { readonly type?: string; readonly text?: string };
    };
    try {
      event = JSON.parse(data) as typeof event;
    } catch {
      return;
    }
    if (event.type === "error") {
      throw new AuxModelError({
        message: `Aux model ${model} stream error: ${event.error?.message ?? "interrupted"}`,
      });
    }
    if (event.type === "content_block_start" && event.content_block?.type === "text") {
      output += event.content_block.text ?? "";
    } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
      output += event.delta.text ?? "";
    }
  };

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        consumeLine(buffer + decoder.decode());
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
      if (buffer.length + output.length > 4_000_000) {
        throw new AuxModelError({ message: `Aux model ${model} stream exceeded size limit.` });
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return output.trim();
}

export async function completeAuxText(
  stateDir: string | undefined,
  input: Omit<AuxRequestInput, "stream">,
): Promise<{ readonly text: string; readonly model: string; readonly attempts: number }> {
  // Always request stream: true to match real Claude Code CLI traffic and ensure upstream usage accounting.
  const { response, model, attempts } = await requestAuxMessages(stateDir, {
    ...input,
    stream: true,
  });
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  let text: string;
  if (contentType.includes("text/event-stream") && response.body) {
    text = await readAnthropicSseText(response.body, model);
  } else {
    const payload = (await response.json()) as {
      readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
    };
    text = (payload.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text ?? "")
      .join("\n")
      .trim();
  }
  if (!text) {
    throw new AuxModelError({
      message: `Aux model ${model} returned empty text content.`,
    });
  }
  return { text, model, attempts };
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return null;
}
