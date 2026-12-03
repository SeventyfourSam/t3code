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
}

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// Per-profile round-robin cursor so concurrent requests distribute across independent model buckets.
const cursors = new Map<string, number>();

function pickOrderedModels(
  profileKey: string,
  models: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (models.length <= 1) return models;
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
  const deadline = Date.now() + policy.totalTimeoutMs;
  let attempts = 0;
  let lastError = "no response";

  while (true) {
    if (input.signal?.aborted) {
      throw new AuxModelError({ message: "Aux model request was aborted." });
    }
    const ordered = pickOrderedModels(input.profile, configuredModels);
    let anyRetryable = false;

    for (const model of ordered) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new AuxModelError({
          message: `Aux model pool timed out after ${attempts} attempt(s): ${lastError}`,
        });
      }
      const retryCount = attempts;
      attempts += 1;
      const requestedMax = input.maxTokens ?? 2048;
      const maxTokens = thinkingSet.has(model) ? Math.max(requestedMax, 4096) : requestedMax;
      const perTimeout = Math.min(remainingMs, policy.perRequestTimeoutMs);
      const signal = input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(perTimeout)])
        : AbortSignal.timeout(perTimeout);

      try {
        // @effect-diagnostics-next-line globalFetch:off -- Consumes streaming/non-streaming response bodies with AbortSignal.
        const response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal,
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
          return { response, model, attempts };
        }

        await response.body?.cancel();
        lastError = `${model} HTTP ${response.status}`;
        if (RETRYABLE_HTTP_STATUS.has(response.status)) {
          anyRetryable = true;
        }
        // On non-retryable 4xx (e.g. model does not support images), skip this model and try next.
      } catch (error) {
        if (input.signal?.aborted) {
          throw new AuxModelError({ message: "Aux model request was aborted." });
        }
        anyRetryable = true;
        lastError = `${model}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    if (!anyRetryable) {
      throw new AuxModelError({
        message: `Aux model pool failed after ${attempts} attempt(s): ${lastError}`,
      });
    }
    const sleepMs = Math.min(policy.retryDelayMs, deadline - Date.now());
    if (sleepMs <= 0) {
      throw new AuxModelError({
        message: `Aux model pool timed out after ${attempts} attempt(s): ${lastError}`,
      });
    }
    await sleepAbortable(sleepMs, input.signal);
  }
}

export async function completeAuxText(
  stateDir: string | undefined,
  input: Omit<AuxRequestInput, "stream">,
): Promise<{ readonly text: string; readonly model: string; readonly attempts: number }> {
  const { response, model, attempts } = await requestAuxMessages(stateDir, {
    ...input,
    stream: false,
  });
  const payload = (await response.json()) as {
    readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  };
  const text = (payload.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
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
