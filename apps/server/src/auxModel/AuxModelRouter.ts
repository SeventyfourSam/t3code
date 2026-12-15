// oxlint-disable effecttsgo/global-timers effecttsgo/global-date -- Plain async HTTP failover helper shared across non-Effect translation and Effect callers.

/**
 * Plain-async Anthropic-protocol HTTP router with round-robin model failover, 429 backoff, and multi-timer SSE stall detection.
 * Shared by `translation/translate.ts`, `PeekImageService.ts`, `TrafficMonitorService.ts`, `BarkNotificationService.ts`, and `orchestration-v2/*`.
 * Reads `<stateDir>/context-policy.json` (`auxModel`) with per-call overrides and sends Claude Code CLI headers + session UUID.
 */

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generates Claude Code session UUID headers outside Effect.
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
  readonly source?: { readonly type: "base64"; readonly media_type: string; readonly data: string };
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
  readonly rotateUntilSuccess?: boolean;
  readonly singleAttempt?: boolean;
}
export interface AuxStreamTimeouts {
  readonly idleTimeoutMs: number;
  readonly firstTextTimeoutMs: number;
  readonly totalTimeoutMs: number;
}
type AuxResponseContext = {
  readonly response: Response;
  readonly model: string;
  readonly attempts: number;
  readonly controller: AbortController;
  readonly streamTimeouts: AuxStreamTimeouts;
};

const RETRYABLE_HTTP = new Set([408, 429, 500, 502, 503, 504]);
const MAX_BACKOFF_MS = 5_000;
const cursors = new Map<string, number>();
const auxErr = (message: string) => new AuxModelError({ message });

function parseRetryAfterMs(v: string | null) {
  if (!v) return null;
  const s = Number(v.trim());
  const ms = Number.isFinite(s) && s > 0 ? Math.round(s * 1_000) : Date.parse(v) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(MAX_BACKOFF_MS, ms) : null;
}

// Round-robin only the top 3 primary models by default (keeping deeper fallbacks in reserve), or the full list when `full` is set.
function pickOrderedModels(key: string, models: ReadonlyArray<string>, full = false) {
  if (models.length <= 1) return models;
  const w = full ? models.length : Math.min(3, models.length);
  const off = (cursors.get(key) ?? 0) % w;
  cursors.set(key, (off + 1) % w);
  return [...models.slice(off, w), ...models.slice(0, off), ...models.slice(w)];
}

const sleepAbortable = (ms: number, signal?: AbortSignal) =>
  ms <= 0
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new Error("Aborted"));
        const onAbort = () => {
          clearTimeout(t);
          reject(signal?.reason ?? new Error("Aborted"));
        };
        const t = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      });

// Races each `reader.read()` against total, first-text, and per-chunk idle timers because stalled proxies leave reads pending forever.
export async function readStreamChunksWithTimeouts(
  body: ReadableStream<Uint8Array>,
  options: {
    readonly controller?: AbortController | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeouts?: AuxStreamTimeouts | undefined;
    readonly label?: string | undefined;
    readonly onChunk: (chunk: Uint8Array, markTextReceived: () => void) => boolean | void;
    readonly onDone?: () => void;
  },
): Promise<void> {
  const reader = body.getReader();
  const signal = options.controller?.signal ?? options.signal;
  const label = options.label ?? "Aux model";
  let [timeoutMsg, gotText] = [null as string | null, false];
  let [idleTimer, firstTimer, totalTimer]: Array<ReturnType<typeof setTimeout> | undefined> = [
    undefined,
    undefined,
    undefined,
  ];
  let rejectAbort!: (err: Error) => void;
  const abortPromise = new Promise<never>((_, rej) => void (rejectAbort = rej));
  void abortPromise.catch(() => undefined);

  const arm = (ms: number | undefined, reason: string) =>
    ms && ms > 0
      ? setTimeout(() => {
          if (timeoutMsg !== null) return;
          const err = auxErr((timeoutMsg = reason));
          rejectAbort(err);
          options.controller?.abort(err);
          void reader.cancel().catch(() => undefined);
        }, ms)
      : undefined;
  const onAbort = () => {
    rejectAbort(
      auxErr(
        timeoutMsg ??
          (signal?.reason instanceof Error
            ? signal.reason.message
            : `${label} stream was aborted.`),
      ),
    );
    void reader.cancel().catch(() => undefined);
  };
  const markText = () => {
    if (gotText) return;
    gotText = true;
    clearTimeout(firstTimer);
    firstTimer = undefined;
  };

  try {
    if (signal?.aborted) {
      onAbort();
      await abortPromise;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const t = options.timeouts;
    totalTimer = arm(t?.totalTimeoutMs, `${label} stream timed out after ${t?.totalTimeoutMs}ms.`);
    firstTimer = arm(
      t?.firstTextTimeoutMs,
      `${label} produced no text within ${t?.firstTextTimeoutMs}ms.`,
    );
    while (true) {
      idleTimer = arm(t?.idleTimeoutMs, `${label} stream stalled for ${t?.idleTimeoutMs}ms.`);
      const readP = reader.read();
      void readP.catch(() => undefined);
      const chunk = await Promise.race([readP, abortPromise]);
      clearTimeout(idleTimer);
      idleTimer = undefined;
      if (timeoutMsg !== null) throw auxErr(timeoutMsg);
      if (chunk.done) {
        options.onDone?.();
        break;
      }
      if (options.onChunk(chunk.value, markText) === true) break;
    }
  } finally {
    for (const timer of [idleTimer, firstTimer, totalTimer]) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {}
  }
}

// Caps buffered + output text at 4 MB; in `strict` mode (translation), malformed JSON throws and reading stops on `message_stop`.
export async function readAnthropicSse(
  body: ReadableStream<Uint8Array>,
  options: {
    readonly controller?: AbortController | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeouts?: AuxStreamTimeouts | undefined;
    readonly label: string;
    readonly strict?: boolean;
    readonly streamErrorMessage?: (detail?: string) => string;
    readonly sizeLimitMessage?: string;
  },
): Promise<{ readonly output: string; readonly completed: boolean; readonly stopReason?: string }> {
  const decoder = new TextDecoder();
  let [buffer, output, completed] = ["", "", false];
  let stopReason: string | undefined;
  const consumeLine = (line: string, markText: () => void) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let ev: {
      type?: string;
      error?: { message?: string };
      content_block?: { type?: string; text?: string };
      delta?: { type?: string; text?: string; stop_reason?: string };
    };
    try {
      ev = JSON.parse(data) as typeof ev;
    } catch (e) {
      if (options.strict) throw e;
      return;
    }
    if (ev.type === "error")
      throw auxErr(
        options.streamErrorMessage?.(ev.error?.message) ??
          `${options.label} stream error: ${ev.error?.message ?? "interrupted"}`,
      );
    const text =
      ev.type === "content_block_start" && ev.content_block?.type === "text"
        ? (ev.content_block.text ?? "")
        : ev.type === "content_block_delta" && ev.delta?.type === "text_delta"
          ? (ev.delta.text ?? "")
          : "";
    if (text) {
      output += text;
      markText();
    }
    if (ev.type === "message_delta") stopReason = ev.delta?.stop_reason ?? stopReason;
    if (ev.type === "message_stop") completed = true;
  };
  await readStreamChunksWithTimeouts(body, {
    controller: options.controller,
    signal: options.signal,
    timeouts: options.timeouts,
    label: options.label,
    onChunk: (chunk, markText) => {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) consumeLine(line, markText);
      if (buffer.length + output.length > 4_000_000)
        throw auxErr(options.sizeLimitMessage ?? `${options.label} stream exceeded size limit.`);
      return options.strict ? completed : undefined;
    },
    onDone: () => consumeLine(buffer + decoder.decode(), () => undefined),
  });
  return { output, completed, ...(stopReason !== undefined ? { stopReason } : {}) };
}

export async function runAuxWithFailover<T>(
  stateDir: string | undefined,
  input: AuxRequestInput,
  consume: (ctx: AuxResponseContext) => Promise<T>,
): Promise<{ readonly value: T; readonly model: string; readonly attempts: number }> {
  const basePol = readContextPolicySync(stateDir).auxModel;
  const ov = input.policyOverride;
  const policy: AuxModelPolicy = ov
    ? {
        ...basePol,
        ...ov,
        profiles: ov.profiles ?? basePol.profiles,
        thinkingModels: ov.thinkingModels ?? basePol.thinkingModels,
        headers: ov.headers ? { ...basePol.headers, ...ov.headers } : basePol.headers,
      }
    : basePol;
  const endpoint = URL.parse(policy.endpoint);
  if (!endpoint) throw auxErr(`Invalid aux model endpoint: ${policy.endpoint}`);
  if (
    (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") ||
    endpoint.username ||
    endpoint.password
  )
    throw auxErr("Aux model endpoint must be an HTTP or HTTPS URL without embedded credentials.");
  const models = input.modelsOverride ?? policy.profiles[input.profile];
  if (!models.length) throw auxErr(`No models configured for aux profile "${input.profile}".`);

  const thinking = new Set(policy.thinkingModels);
  const sessionId = input.sessionId ?? NodeCrypto.randomUUID();
  const messages = input.messages.map((m) => ({
    role: m.role,
    content:
      typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content,
  }));
  const [rotateAll, single] = [input.rotateUntilSuccess === true, input.singleAttempt === true];
  const checkAbort = () => {
    if (input.signal?.aborted) throw auxErr("Aux model request was aborted.");
  };
  let [deadline, attempts, rlPasses, lastError] = [
    Date.now() + policy.totalTimeoutMs,
    0,
    0,
    "no response",
  ];

  while (true) {
    checkAbort();
    const ordered = single ? [models[0]!] : pickOrderedModels(input.profile, models, rotateAll);
    let [anyRetryable, saw429] = [false, false];
    let retryHint: number | null = null;

    for (const model of ordered) {
      const remMs = deadline - Date.now();
      // Lift the outer pool deadline on `single`, `rotateUntilSuccess`, or 429 passes so rate-limited retries rotate instead of expiring early.
      const unbounded = single || rotateAll || saw429 || rlPasses > 0;
      if (!unbounded && remMs <= 0)
        throw auxErr(`Aux model pool timed out after ${attempts} attempt(s): ${lastError}`);
      const retryCount = attempts++;
      const reqMax = input.maxTokens ?? 2048;
      const perTimeout = unbounded
        ? policy.perRequestTimeoutMs
        : Math.min(Math.max(1, remMs), policy.perRequestTimeoutMs);
      const ctrl = new AbortController();
      const onOuter = () => ctrl.abort(input.signal?.reason);
      checkAbort();
      input.signal?.addEventListener("abort", onOuter, { once: true });
      const timer = setTimeout(
        () => ctrl.abort(new DOMException("The request timed out.", "TimeoutError")),
        perTimeout,
      );

      try {
        // oxlint-disable-next-line effecttsgo/global-fetch -- Consumes streaming/non-streaming response bodies with AbortSignal.
        const response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal: ctrl.signal,
          headers: {
            ...policy.headers,
            "x-stainless-retry-count": String(retryCount),
            "x-claude-code-session-id": sessionId,
            ...(policy.apiKey ? { "x-api-key": policy.apiKey } : {}),
          },
          body: JSON.stringify({
            model,
            // Thinking-enabled models need at least 4096 max_tokens so reasoning tokens do not starve the final answer.
            max_tokens: thinking.has(model) ? Math.max(reqMax, 4096) : reqMax,
            ...(input.stream ? { stream: true } : {}),
            ...(input.system ? { system: [{ type: "text", text: input.system }] } : {}),
            messages,
          }),
        });
        clearTimeout(timer);
        if (response.ok) {
          const cap = (k: "streamIdleTimeoutMs" | "streamFirstTextTimeoutMs") =>
            ov?.perRequestTimeoutMs !== undefined && ov[k] === undefined
              ? Math.min(policy[k], policy.perRequestTimeoutMs)
              : policy[k];
          const total = unbounded
            ? policy.streamTotalTimeoutMs
            : Math.max(1, Math.min(policy.streamTotalTimeoutMs, deadline - Date.now()));
          const streamTimeouts: AuxStreamTimeouts = {
            idleTimeoutMs: Math.max(1, Math.min(cap("streamIdleTimeoutMs"), total)),
            firstTextTimeoutMs: Math.max(1, Math.min(cap("streamFirstTextTimeoutMs"), total)),
            totalTimeoutMs: total,
          };
          const value = await consume({
            response,
            model,
            attempts,
            controller: ctrl,
            streamTimeouts,
          });
          if (rotateAll && models.length > 1) {
            const idx = models.indexOf(model);
            if (idx >= 0) cursors.set(input.profile, (idx + 1) % models.length);
          }
          return { value, model, attempts };
        }
        const retryAfter =
          response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : null;
        await response.body?.cancel();
        if (single) throw auxErr(`HTTP ${response.status}`);
        lastError = `${model} HTTP ${response.status}`;
        if (response.status === 429) {
          saw429 = anyRetryable = true;
          if (retryAfter !== null)
            retryHint = retryHint === null ? retryAfter : Math.min(retryHint, retryAfter);
        } else if (RETRYABLE_HTTP.has(response.status)) anyRetryable = true;
      } catch (err) {
        if (!ctrl.signal.aborted) ctrl.abort(err);
        if (single) throw err;
        checkAbort();
        anyRetryable = true;
        lastError = `${model}: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onOuter);
      }
    }

    if (!anyRetryable && !rotateAll)
      throw auxErr(`Aux model pool failed after ${attempts} attempt(s): ${lastError}`);
    if (rotateAll || saw429) {
      deadline = Date.now() + policy.totalTimeoutMs;
      const base = Math.max(10, policy.retryDelayMs);
      await sleepAbortable(
        rotateAll
          ? base
          : retryHint !== null
            ? Math.max(base, retryHint)
            : Math.min(MAX_BACKOFF_MS, Math.round(base * Math.min(5, ++rlPasses))),
        input.signal,
      );
      continue;
    }
    rlPasses = 0;
    const sleepMs = Math.min(policy.retryDelayMs, deadline - Date.now());
    if (sleepMs <= 0)
      throw auxErr(`Aux model pool timed out after ${attempts} attempt(s): ${lastError}`);
    await sleepAbortable(sleepMs, input.signal);
  }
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
    async ({ response, model: m, controller, streamTimeouts }) => {
      const ct = response.headers.get("content-type")?.toLowerCase() ?? "";
      let out: string;
      if (ct.includes("text/event-stream") && response.body) {
        out = (
          await readAnthropicSse(response.body, {
            controller,
            timeouts: streamTimeouts,
            label: `Aux model ${m}`,
          })
        ).output.trim();
      } else {
        const t = setTimeout(
          () =>
            controller.abort(
              auxErr(
                `Aux model ${m} response body timed out after ${streamTimeouts.idleTimeoutMs}ms.`,
              ),
            ),
          streamTimeouts.idleTimeoutMs,
        );
        try {
          const body = (await response.json()) as {
            content?: Array<{ type?: string; text?: string }>;
          };
          out = (body.content ?? [])
            .flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []))
            .join("\n")
            .trim();
        } finally {
          clearTimeout(t);
        }
      }
      if (!out) throw auxErr(`Aux model ${m} returned empty text content.`);
      return out;
    },
  );
  return { text, model, attempts };
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const t = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(t)?.[1]?.trim();
  const [first, last] = [t.indexOf("{"), t.lastIndexOf("}")];
  for (const c of [fenced, t, first >= 0 && last > first ? t.slice(first, last + 1) : undefined]) {
    if (!c) continue;
    try {
      const p: unknown = JSON.parse(c);
      if (p !== null && typeof p === "object" && !Array.isArray(p))
        return p as Record<string, unknown>;
    } catch {}
  }
  return null;
}
