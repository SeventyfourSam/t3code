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

export interface AuxStreamTimeouts {
  readonly idleTimeoutMs: number;
  readonly firstTextTimeoutMs: number;
  readonly totalTimeoutMs: number;
}

export interface AuxResponseContext {
  readonly response: Response;
  readonly model: string;
  readonly attempts: number;
  readonly controller: AbortController;
  readonly streamTimeouts: AuxStreamTimeouts;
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

function computeStreamTimeouts(
  policy: AuxModelPolicy,
  override: Partial<AuxModelPolicy> | undefined,
  remainingMs: number,
  unboundedTotal: boolean,
): AuxStreamTimeouts {
  const clampByPerRequest = override?.perRequestTimeoutMs !== undefined;
  const baseIdle =
    clampByPerRequest && override?.streamIdleTimeoutMs === undefined
      ? Math.min(policy.streamIdleTimeoutMs, policy.perRequestTimeoutMs)
      : policy.streamIdleTimeoutMs;
  const baseFirstText =
    clampByPerRequest && override?.streamFirstTextTimeoutMs === undefined
      ? Math.min(policy.streamFirstTextTimeoutMs, policy.perRequestTimeoutMs)
      : policy.streamFirstTextTimeoutMs;
  const totalTimeoutMs = unboundedTotal
    ? policy.streamTotalTimeoutMs
    : Math.max(1, Math.min(policy.streamTotalTimeoutMs, remainingMs));
  return {
    idleTimeoutMs: Math.max(1, Math.min(baseIdle, totalTimeoutMs)),
    firstTextTimeoutMs: Math.max(1, Math.min(baseFirstText, totalTimeoutMs)),
    totalTimeoutMs,
  };
}

export async function readStreamChunksWithTimeouts(
  body: ReadableStream<Uint8Array>,
  options: {
    readonly controller?: AbortController;
    readonly signal?: AbortSignal;
    readonly timeouts?: AuxStreamTimeouts;
    readonly label?: string;
    readonly onChunk: (chunk: Uint8Array, markTextReceived: () => void) => boolean | void;
    readonly onDone?: () => void;
  },
): Promise<void> {
  const reader = body.getReader();
  const signal = options.controller?.signal ?? options.signal;
  const label = options.label ?? "Aux model";
  let timeoutMessage: string | null = null;
  let gotText = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let firstTextTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: ((error: Error) => void) | null = null;

  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  void abortPromise.catch(() => undefined);

  const triggerTimeout = (reason: string) => {
    if (timeoutMessage !== null) return;
    timeoutMessage = reason;
    const error = new AuxModelError({ message: reason });
    rejectAbort?.(error);
    options.controller?.abort(error);
    void reader.cancel().catch(() => undefined);
  };

  const onSignalAbort = () => {
    const message =
      timeoutMessage ??
      (signal?.reason instanceof Error ? signal.reason.message : `${label} stream was aborted.`);
    rejectAbort?.(new AuxModelError({ message }));
    void reader.cancel().catch(() => undefined);
  };

  const markTextReceived = () => {
    if (gotText) return;
    gotText = true;
    if (firstTextTimer !== undefined) {
      clearTimeout(firstTextTimer);
      firstTextTimer = undefined;
    }
  };

  try {
    if (signal?.aborted) {
      onSignalAbort();
      await abortPromise;
    }
    signal?.addEventListener("abort", onSignalAbort, { once: true });

    const timeouts = options.timeouts;
    if (timeouts && timeouts.totalTimeoutMs > 0) {
      totalTimer = setTimeout(() => {
        triggerTimeout(`${label} stream timed out after ${timeouts.totalTimeoutMs}ms.`);
      }, timeouts.totalTimeoutMs);
    }
    if (timeouts && timeouts.firstTextTimeoutMs > 0) {
      firstTextTimer = setTimeout(() => {
        triggerTimeout(`${label} produced no text within ${timeouts.firstTextTimeoutMs}ms.`);
      }, timeouts.firstTextTimeoutMs);
    }

    while (true) {
      if (timeouts && timeouts.idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          triggerTimeout(`${label} stream stalled for ${timeouts.idleTimeoutMs}ms.`);
        }, timeouts.idleTimeoutMs);
      }
      const readPromise = reader.read();
      void readPromise.catch(() => undefined);
      const chunk = await Promise.race([readPromise, abortPromise]);
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (timeoutMessage !== null) {
        throw new AuxModelError({ message: timeoutMessage });
      }
      if (chunk.done) {
        options.onDone?.();
        break;
      }
      if (options.onChunk(chunk.value, markTextReceived) === true) {
        break;
      }
    }
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (firstTextTimer !== undefined) clearTimeout(firstTextTimer);
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    signal?.removeEventListener("abort", onSignalAbort);
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if lock was already released.
    }
  }
}

/**
 * Unified multi-model Anthropic Messages failover runner for decision, vision, and translation workloads.
 * Handles connect timeouts, post-200 stream timeouts, stream errors, and 429/5xx by aborting the
 * active attempt and rotating immediately to the next configured model.
 */
export async function runAuxWithFailover<T>(
  stateDir: string | undefined,
  input: AuxRequestInput,
  consume: (ctx: AuxResponseContext) => Promise<T>,
): Promise<{ readonly value: T; readonly model: string; readonly attempts: number }> {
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
      const unboundedTotal = rotateUntilSuccess || sawRateLimit || consecutiveRateLimitPasses > 0;
      if (!unboundedTotal && remainingMs <= 0) {
        throw new AuxModelError({
          message: `Aux model pool timed out after ${attempts} attempt(s): ${lastError}`,
        });
      }
      const retryCount = attempts;
      attempts += 1;
      const requestedMax = input.maxTokens ?? 2048;
      const maxTokens = thinkingSet.has(model) ? Math.max(requestedMax, 4096) : requestedMax;
      const perTimeout = unboundedTotal
        ? policy.perRequestTimeoutMs
        : Math.min(Math.max(1, remainingMs), policy.perRequestTimeoutMs);
      // @effect-diagnostics-next-line abortControllerInEffect:off -- Per-attempt controller aborts stalled connects and SSE streams.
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

        clearTimeout(timeoutHandle);

        if (response.ok) {
          const streamTimeouts = computeStreamTimeouts(
            policy,
            input.policyOverride,
            deadline - Date.now(),
            unboundedTotal,
          );
          const value = await consume({
            response,
            model,
            attempts,
            controller: attemptController,
            streamTimeouts,
          });
          input.signal?.removeEventListener("abort", onOuterAbort);
          if (rotateUntilSuccess && configuredModels.length > 1) {
            const idx = configuredModels.indexOf(model);
            if (idx >= 0) cursors.set(input.profile, (idx + 1) % configuredModels.length);
          }
          return { value, model, attempts };
        }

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
        if (!attemptController.signal.aborted) {
          attemptController.abort(error);
        }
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
  controller: AbortController,
  timeouts: AuxStreamTimeouts,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let output = "";

  const consumeLine = (line: string, markTextReceived: () => void) => {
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
      const text = event.content_block.text ?? "";
      if (text.length > 0) {
        output += text;
        markTextReceived();
      }
    } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
      const text = event.delta.text ?? "";
      if (text.length > 0) {
        output += text;
        markTextReceived();
      }
    }
  };

  await readStreamChunksWithTimeouts(body, {
    controller,
    timeouts,
    label: `Aux model ${model}`,
    onChunk: (chunk, markTextReceived) => {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) consumeLine(line, markTextReceived);
      if (buffer.length + output.length > 4_000_000) {
        throw new AuxModelError({ message: `Aux model ${model} stream exceeded size limit.` });
      }
    },
    onDone: () => {
      consumeLine(buffer + decoder.decode(), () => undefined);
    },
  });
  return output.trim();
}

export async function completeAuxText(
  stateDir: string | undefined,
  input: Omit<AuxRequestInput, "stream">,
): Promise<{ readonly text: string; readonly model: string; readonly attempts: number }> {
  // Always request stream: true to match real Claude Code CLI traffic and ensure upstream usage accounting.
  const {
    value: text,
    model,
    attempts,
  } = await runAuxWithFailover(
    stateDir,
    { ...input, stream: true },
    async ({ response, model: attemptModel, controller, streamTimeouts }) => {
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      let text: string;
      if (contentType.includes("text/event-stream") && response.body) {
        text = await readAnthropicSseText(response.body, attemptModel, controller, streamTimeouts);
      } else {
        const jsonTimer = setTimeout(() => {
          controller.abort(
            new AuxModelError({
              message: `Aux model ${attemptModel} response body timed out after ${streamTimeouts.idleTimeoutMs}ms.`,
            }),
          );
        }, streamTimeouts.idleTimeoutMs);
        try {
          const payload = (await response.json()) as {
            readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
          };
          text = (payload.content ?? [])
            .filter((block) => block.type === "text" && typeof block.text === "string")
            .map((block) => block.text ?? "")
            .join("\n")
            .trim();
        } finally {
          clearTimeout(jsonTimer);
        }
      }
      if (!text) {
        throw new AuxModelError({
          message: `Aux model ${attemptModel} returned empty text content.`,
        });
      }
      return text;
    },
  );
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
