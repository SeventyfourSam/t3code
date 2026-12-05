// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses bounded sync file tail reads to avoid loading multi-hundred-MB transcripts into memory.
import * as NodeFS from "node:fs";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ContextSegment,
  OrchestrationV2ContextSegmentKey,
  OrchestrationV2ContextStepGrowth,
  OrchestrationV2ContextToolStat,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ThreadContextBreakdown,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderThreadId,
} from "@t3tools/contracts";

const MAX_FULL_READ_BYTES = 16 * 1024 * 1024;
const TAIL_READ_BYTES = 8 * 1024 * 1024;
const MAX_RECENT_GROWTH = 6;
const MAX_TOP_TOOLS = 6;

interface BucketAccum {
  bytes: number;
  tokens: number;
}

interface ToolAccum {
  calls: number;
  bytes: number;
  tokens: number;
}

interface ParsedTranscriptStats {
  readonly source: "antigravity" | "claudeAgent" | "codex";
  readonly firstStepInputTokens: number | null;
  readonly firstUserTokens: number;
  readonly latestInputTokens: number | null;
  readonly latestCacheReadTokens: number | null;
  readonly steps: ReadonlyArray<OrchestrationV2ContextStepGrowth>;
  readonly conversation: BucketAccum;
  readonly toolCalls: BucketAccum;
  readonly toolOutputs: BucketAccum;
  readonly reasoning: BucketAccum;
  readonly tools: Map<string, ToolAccum>;
}

const toNonNeg = (value: number): number =>
  Math.max(0, Math.round(Number.isFinite(value) ? value : 0));

const toInt = (value: number): number => Math.round(Number.isFinite(value) ? value : 0);

/** Estimates token count accurately for mixed ASCII and CJK content. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 0x80) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.round(ascii / 4 + nonAscii / 1.5));
}

function addText(bucket: BucketAccum, text: string | null | undefined): number {
  if (!text) return 0;
  const bytes = Buffer.byteLength(text, "utf8");
  const tokens = estimateTextTokens(text);
  bucket.bytes += bytes;
  bucket.tokens += tokens;
  return tokens;
}

function recordTool(
  tools: Map<string, ToolAccum>,
  rawName: string | null | undefined,
  text: string | null | undefined,
  incrementCall: boolean,
): void {
  const name = normalizeToolName(rawName);
  const existing = tools.get(name) ?? { calls: 0, bytes: 0, tokens: 0 };
  if (incrementCall) existing.calls += 1;
  if (text) {
    existing.bytes += Buffer.byteLength(text, "utf8");
    existing.tokens += estimateTextTokens(text);
  }
  tools.set(name, existing);
}

function normalizeToolName(rawName: string | null | undefined): string {
  const trimmed = (rawName ?? "").trim();
  if (!trimmed) return "unknown";
  // Strip verbose provider MCP prefixes for readability (e.g. mcp_t3-code_read_file -> t3:read_file)
  if (trimmed.startsWith("mcp_t3-code_")) {
    return `t3:${trimmed.slice("mcp_t3-code_".length)}`;
  }
  if (trimmed.startsWith("mcp__t3-code__")) {
    return `t3:${trimmed.slice("mcp__t3-code__".length)}`;
  }
  return trimmed;
}

function stringifyUnknown(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function readBoundedTextSync(filePath: string): string | null {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return null;
    if (stat.size <= MAX_FULL_READ_BYTES) {
      return NodeFS.readFileSync(filePath, "utf8");
    }
    const fd = NodeFS.openSync(filePath, "r");
    try {
      const start = Math.max(0, stat.size - TAIL_READ_BYTES);
      const length = stat.size - start;
      const buf = Buffer.allocUnsafe(length);
      const bytesRead = NodeFS.readSync(fd, buf, 0, length, start);
      const text = buf.toString("utf8", 0, bytesRead);
      const firstNewline = text.indexOf("\n");
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function resetAccum() {
  return {
    firstStepInputTokens: null as number | null,
    firstUserTokens: 0,
    conversation: { bytes: 0, tokens: 0 },
    toolCalls: { bytes: 0, tokens: 0 },
    toolOutputs: { bytes: 0, tokens: 0 },
    reasoning: { bytes: 0, tokens: 0 },
    tools: new Map<string, ToolAccum>(),
    steps: [] as Array<OrchestrationV2ContextStepGrowth>,
  };
}

function parseAntigravityTranscript(raw: string): ParsedTranscriptStats {
  let state = resetAccum();
  let latestInputTokens: number | null = null;
  let latestCacheReadTokens: number | null = null;
  let prevInputTokens: number | null = null;
  let pendingToolNames: Array<string> = [];
  let stepSeq = 0;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type : "";
    if (type === "USER_INPUT") {
      pendingToolNames = [];
      const userTok = addText(state.conversation, stringifyUnknown(obj.content));
      if (state.firstStepInputTokens === null) state.firstUserTokens += userTok;
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      stepSeq += 1;
      const uncachedInput =
        typeof obj.input_tokens === "number" && Number.isFinite(obj.input_tokens)
          ? toNonNeg(obj.input_tokens)
          : null;
      const cacheReadTokens =
        typeof obj.cache_read_tokens === "number" && Number.isFinite(obj.cache_read_tokens)
          ? toNonNeg(obj.cache_read_tokens)
          : null;
      // Antigravity transcript_full.jsonl logs uncached input_tokens separately from cache_read_tokens.
      const totalInputTokens =
        uncachedInput !== null || cacheReadTokens !== null
          ? toNonNeg((uncachedInput ?? 0) + (cacheReadTokens ?? 0))
          : null;

      // Detect an internal compaction drop (>35% sudden reduction) and focus breakdown on active segment.
      if (
        totalInputTokens !== null &&
        prevInputTokens !== null &&
        prevInputTokens > 15_000 &&
        totalInputTokens < prevInputTokens * 0.65
      ) {
        state = resetAccum();
        pendingToolNames = [];
      }

      if (totalInputTokens !== null && totalInputTokens > 0) {
        if (state.firstStepInputTokens === null) state.firstStepInputTokens = totalInputTokens;
        const delta = prevInputTokens === null ? 0 : totalInputTokens - prevInputTokens;
        state.steps.push({
          stepIndex: typeof obj.step_index === "number" ? toNonNeg(obj.step_index) : stepSeq,
          inputTokens: totalInputTokens,
          deltaTokens: toInt(delta),
          cacheReadTokens,
        });
        latestInputTokens = totalInputTokens;
        latestCacheReadTokens = cacheReadTokens;
        prevInputTokens = totalInputTokens;
      }

      if (typeof obj.content === "string" && obj.content.length > 0) {
        addText(state.conversation, obj.content);
      }
      if (typeof obj.thinking === "string" && obj.thinking.length > 0) {
        addText(state.reasoning, obj.thinking);
      }

      pendingToolNames = [];
      if (Array.isArray(obj.tool_calls)) {
        for (const call of obj.tool_calls) {
          if (!call || typeof call !== "object") continue;
          const rec = call as Record<string, unknown>;
          const name = typeof rec.name === "string" ? rec.name : "tool";
          const argsText = stringifyUnknown(rec.args ?? rec.arguments);
          addText(state.toolCalls, `${name} ${argsText}`);
          recordTool(state.tools, name, argsText, true);
          pendingToolNames.push(name);
        }
      }
      continue;
    }

    if (type === "GENERIC" || type.includes("TOOL") || type.includes("COMMAND")) {
      const content = stringifyUnknown(obj.content);
      const attributedName =
        pendingToolNames.shift() ?? (type === "GENERIC" ? "tool_result" : type);
      addText(state.toolOutputs, content);
      recordTool(state.tools, attributedName, content, false);
    }
  }

  return {
    source: "antigravity",
    firstStepInputTokens: state.firstStepInputTokens,
    firstUserTokens: state.firstUserTokens,
    latestInputTokens,
    latestCacheReadTokens,
    steps: state.steps,
    conversation: state.conversation,
    toolCalls: state.toolCalls,
    toolOutputs: state.toolOutputs,
    reasoning: state.reasoning,
    tools: state.tools,
  };
}

function parseClaudeTranscript(raw: string): ParsedTranscriptStats {
  let state = resetAccum();
  const toolNameById = new Map<string, string>();
  let latestInputTokens: number | null = null;
  let latestCacheReadTokens: number | null = null;
  let prevInputTokens: number | null = null;
  let stepSeq = 0;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type : "";
    const subtype = typeof obj.subtype === "string" ? obj.subtype : "";
    if (type === "system" && subtype === "compact_boundary") {
      state = resetAccum();
      toolNameById.clear();
      prevInputTokens = null;
      continue;
    }

    const message =
      obj.message && typeof obj.message === "object"
        ? (obj.message as Record<string, unknown>)
        : null;
    if (!message) continue;

    if (type === "assistant") {
      const usage =
        message.usage && typeof message.usage === "object"
          ? (message.usage as Record<string, unknown>)
          : null;
      if (usage) {
        const inputBase = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
        const cacheRead =
          typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
        const cacheCreate =
          typeof usage.cache_creation_input_tokens === "number"
            ? usage.cache_creation_input_tokens
            : 0;
        const totalIn = toNonNeg(inputBase + cacheRead + cacheCreate);
        if (totalIn > 0) {
          if (state.firstStepInputTokens === null) state.firstStepInputTokens = totalIn;
          stepSeq += 1;
          const delta = prevInputTokens === null ? 0 : totalIn - prevInputTokens;
          state.steps.push({
            stepIndex: stepSeq,
            inputTokens: totalIn,
            deltaTokens: toInt(delta),
            cacheReadTokens: toNonNeg(cacheRead),
          });
          latestInputTokens = totalIn;
          latestCacheReadTokens = toNonNeg(cacheRead);
          prevInputTokens = totalIn;
        }
      }
    }

    const content = message.content;
    if (typeof content === "string") {
      const tok = addText(state.conversation, content);
      if (type === "user" && state.firstStepInputTokens === null) state.firstUserTokens += tok;
      continue;
    }
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      const blockType = typeof b.type === "string" ? b.type : "";
      if (blockType === "text" && typeof b.text === "string") {
        addText(state.conversation, b.text);
      } else if (blockType === "thinking" && typeof b.thinking === "string") {
        addText(state.reasoning, b.thinking);
      } else if (blockType === "tool_use") {
        const name = typeof b.name === "string" ? b.name : "tool";
        if (typeof b.id === "string") toolNameById.set(b.id, name);
        const argsText = stringifyUnknown(b.input);
        addText(state.toolCalls, `${name} ${argsText}`);
        recordTool(state.tools, name, argsText, true);
      } else if (blockType === "tool_result") {
        const toolId = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
        const name = toolNameById.get(toolId) ?? "tool_result";
        const resultText = stringifyUnknown(b.content);
        addText(state.toolOutputs, resultText);
        recordTool(state.tools, name, resultText, false);
      }
    }
  }

  return {
    source: "claudeAgent",
    firstStepInputTokens: state.firstStepInputTokens,
    firstUserTokens: state.firstUserTokens,
    latestInputTokens,
    latestCacheReadTokens,
    steps: state.steps,
    conversation: state.conversation,
    toolCalls: state.toolCalls,
    toolOutputs: state.toolOutputs,
    reasoning: state.reasoning,
    tools: state.tools,
  };
}

function parseCodexTranscript(raw: string): ParsedTranscriptStats {
  let state = resetAccum();
  const toolNameByCallId = new Map<string, string>();
  let latestInputTokens: number | null = null;
  let latestCacheReadTokens: number | null = null;
  let prevInputTokens: number | null = null;
  let stepSeq = 0;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type : "";
    const payload =
      obj.payload && typeof obj.payload === "object"
        ? (obj.payload as Record<string, unknown>)
        : null;
    if (!payload) continue;
    const payloadType = typeof payload.type === "string" ? payload.type : "";

    if (type === "event_msg" && payloadType === "context_compacted") {
      state = resetAccum();
      toolNameByCallId.clear();
      prevInputTokens = null;
      continue;
    }

    if (type === "event_msg" && payloadType === "token_count") {
      const info =
        payload.info && typeof payload.info === "object"
          ? (payload.info as Record<string, unknown>)
          : null;
      const lastUsage =
        info?.last_token_usage && typeof info.last_token_usage === "object"
          ? (info.last_token_usage as Record<string, unknown>)
          : null;
      if (lastUsage && typeof lastUsage.input_tokens === "number" && lastUsage.input_tokens > 0) {
        const inputTokens = toNonNeg(lastUsage.input_tokens);
        const cacheRead =
          typeof lastUsage.cached_input_tokens === "number"
            ? toNonNeg(lastUsage.cached_input_tokens)
            : null;
        if (inputTokens !== prevInputTokens) {
          if (state.firstStepInputTokens === null) state.firstStepInputTokens = inputTokens;
          stepSeq += 1;
          const delta = prevInputTokens === null ? 0 : inputTokens - prevInputTokens;
          state.steps.push({
            stepIndex: stepSeq,
            inputTokens,
            deltaTokens: toInt(delta),
            cacheReadTokens: cacheRead,
          });
          latestInputTokens = inputTokens;
          latestCacheReadTokens = cacheRead;
          prevInputTokens = inputTokens;
        }
      }
      continue;
    }

    if (type !== "response_item") continue;

    if (payloadType === "message") {
      const role = typeof payload.role === "string" ? payload.role : "";
      if (role === "developer" || role === "system") continue;
      addText(state.conversation, stringifyUnknown(payload.content));
    } else if (payloadType === "reasoning") {
      addText(state.reasoning, stringifyUnknown(payload.summary ?? payload.content));
    } else if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      const name = typeof payload.name === "string" ? payload.name : "tool";
      if (typeof payload.call_id === "string") toolNameByCallId.set(payload.call_id, name);
      const argsText = stringifyUnknown(payload.arguments ?? payload.input);
      addText(state.toolCalls, `${name} ${argsText}`);
      recordTool(state.tools, name, argsText, true);
    } else if (
      payloadType === "function_call_output" ||
      payloadType === "custom_tool_call_output"
    ) {
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      const name = toolNameByCallId.get(callId) ?? "tool_output";
      const outText = stringifyUnknown(payload.output);
      addText(state.toolOutputs, outText);
      recordTool(state.tools, name, outText, false);
    }
  }

  return {
    source: "codex",
    firstStepInputTokens: state.firstStepInputTokens,
    firstUserTokens: state.firstUserTokens,
    latestInputTokens,
    latestCacheReadTokens,
    steps: state.steps,
    conversation: state.conversation,
    toolCalls: state.toolCalls,
    toolOutputs: state.toolOutputs,
    reasoning: state.reasoning,
    tools: state.tools,
  };
}

function buildSegments(input: {
  readonly totalTokens: number;
  readonly inferredBaseCapTokens?: number | null | undefined;
  readonly conversation: BucketAccum;
  readonly toolCalls: BucketAccum;
  readonly toolOutputs: BucketAccum;
  readonly reasoning: BucketAccum;
  readonly includeReasoningInContext: boolean;
}): ReadonlyArray<OrchestrationV2ContextSegment> {
  const reasoningTokens = input.includeReasoningInContext ? input.reasoning.tokens : 0;
  const reasoningBytes = input.includeReasoningInContext ? input.reasoning.bytes : 0;

  const rawBuckets: Array<{
    readonly key: OrchestrationV2ContextSegmentKey;
    tokens: number;
    bytes: number;
  }> = [
    { key: "tool_outputs", tokens: input.toolOutputs.tokens, bytes: input.toolOutputs.bytes },
    { key: "tool_calls", tokens: input.toolCalls.tokens, bytes: input.toolCalls.bytes },
    { key: "reasoning", tokens: reasoningTokens, bytes: reasoningBytes },
    { key: "conversation", tokens: input.conversation.tokens, bytes: input.conversation.bytes },
  ];

  const rawHistoryTokens = rawBuckets.reduce((sum, b) => sum + b.tokens, 0);

  let baseOverheadTokens = 0;
  let otherTokens = 0;
  if (input.totalTokens > 0) {
    if (rawHistoryTokens <= input.totalTokens) {
      const residual = input.totalTokens - rawHistoryTokens;
      if (
        input.inferredBaseCapTokens != null &&
        input.inferredBaseCapTokens > 0 &&
        residual > input.inferredBaseCapTokens
      ) {
        // Cap fixed base overhead at first-step baseline; remaining gap is provider envelope / hidden thinking.
        baseOverheadTokens = input.inferredBaseCapTokens;
        otherTokens = residual - input.inferredBaseCapTokens;
      } else {
        baseOverheadTokens = residual;
      }
    } else {
      // History estimate exceeds reported context (e.g., provider-side tool clearing or tighter tokenizer).
      // Scale history buckets proportionally to reported usedTokens while leaving zero inferred base overhead.
      const scale = input.totalTokens / rawHistoryTokens;
      for (const bucket of rawBuckets) {
        bucket.tokens = toNonNeg(bucket.tokens * scale);
      }
      baseOverheadTokens = 0;
    }
  }

  const all: Array<{
    readonly key: OrchestrationV2ContextSegmentKey;
    readonly tokens: number;
    readonly bytes: number;
  }> = [
    {
      key: "base_overhead" as const,
      tokens: toNonNeg(baseOverheadTokens),
      bytes: toNonNeg(baseOverheadTokens * 4),
    },
    ...rawBuckets.map((b) => ({
      key: b.key,
      tokens: toNonNeg(b.tokens),
      bytes: toNonNeg(b.bytes),
    })),
    {
      key: "other" as const,
      tokens: toNonNeg(otherTokens),
      bytes: toNonNeg(otherTokens * 4),
    },
  ].filter((item) => item.tokens > 0);

  const denom = Math.max(
    1,
    all.reduce((sum, item) => sum + item.tokens, 0),
  );

  // Return sorted descending by tokens, except keep base_overhead first for consistent visual anchoring.
  return all.map((item) => ({
    key: item.key,
    tokens: item.tokens,
    bytes: item.bytes,
    sharePct: Math.min(100, Math.round((item.tokens / denom) * 100)),
  }));
}

function computeAvgDeltaPerStep(
  steps: ReadonlyArray<OrchestrationV2ContextStepGrowth>,
): number | null {
  if (steps.length < 2) return null;
  let sum = 0;
  let count = 0;
  for (let i = 1; i < steps.length; i += 1) {
    const step = steps[i]!;
    // Ignore large negative jumps (compaction/pruning boundaries) in average growth rate.
    if (step.deltaTokens < -5_000) continue;
    sum += step.deltaTokens;
    count += 1;
  }
  return count > 0 ? toInt(sum / count) : null;
}

function buildTopTools(
  tools: Map<string, ToolAccum>,
): ReadonlyArray<OrchestrationV2ContextToolStat> {
  return [...tools.entries()]
    .map(([toolName, stat]) => ({
      toolName,
      calls: toNonNeg(stat.calls),
      tokens: toNonNeg(stat.tokens),
      bytes: toNonNeg(stat.bytes),
    }))
    .filter((stat) => stat.tokens > 0 || stat.calls > 0)
    .toSorted((a, b) => b.tokens - a.tokens || b.calls - a.calls)
    .slice(0, MAX_TOP_TOOLS);
}

/** Builds a detailed active context breakdown from a native transcript (preferred) or T3 projection fallback. */
export function analyzeThreadContextBreakdown(input: {
  readonly driver: ProviderDriverKind | null;
  readonly model: string | null;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly transcriptPath: string | null;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): OrchestrationV2ThreadContextBreakdown {
  // Find latest tokenUsage on active core (or thread overall).
  let latestUsage = null as OrchestrationV2ProviderTurn["tokenUsage"] | null;
  const activeTurns = input.providerTurns
    .filter(
      (turn) =>
        input.activeProviderThreadId === null ||
        turn.providerThreadId === input.activeProviderThreadId,
    )
    .toSorted((a, b) => {
      const aTime = a.tokenUsage?.updatedAt ?? "";
      const bTime = b.tokenUsage?.updatedAt ?? "";
      return aTime.localeCompare(bTime);
    });
  for (const turn of activeTurns) {
    if (turn.tokenUsage) {
      latestUsage = turn.tokenUsage;
    }
  }

  let parsed: ParsedTranscriptStats | null = null;
  if (input.transcriptPath) {
    const raw = readBoundedTextSync(input.transcriptPath);
    if (raw) {
      if (input.driver === "antigravity") {
        parsed = parseAntigravityTranscript(raw);
      } else if (input.driver === "claudeAgent") {
        parsed = parseClaudeTranscript(raw);
      } else if (input.driver === "codex") {
        parsed = parseCodexTranscript(raw);
      }
    }
  }

  if (parsed) {
    const usedTokens = toNonNeg(
      parsed.latestInputTokens ?? latestUsage?.usedTokens ?? latestUsage?.inputTokens ?? 0,
    );
    const maxTokens =
      latestUsage?.maxTokens != null
        ? toNonNeg(latestUsage.maxTokens)
        : latestUsage?.effectiveLimitTokens != null
          ? toNonNeg(latestUsage.effectiveLimitTokens)
          : null;
    const cacheRead = parsed.latestCacheReadTokens ?? latestUsage?.cachedInputTokens ?? null;
    const cacheHitPct =
      usedTokens > 0 && cacheRead !== null
        ? Math.min(100, Math.round((cacheRead / usedTokens) * 100))
        : null;

    const inferredBaseCapTokens =
      parsed.firstStepInputTokens !== null
        ? Math.max(0, parsed.firstStepInputTokens - parsed.firstUserTokens)
        : null;
    const segments = buildSegments({
      totalTokens: usedTokens,
      inferredBaseCapTokens,
      conversation: parsed.conversation,
      toolCalls: parsed.toolCalls,
      toolOutputs: parsed.toolOutputs,
      reasoning: parsed.reasoning,
      // Antigravity retains historical thinking inside subsequent prompt context; Claude/Codex also show it if present.
      includeReasoningInContext: parsed.source === "antigravity" || parsed.reasoning.tokens > 0,
    });

    return {
      source: parsed.source,
      driver: input.driver,
      model: input.model,
      usedTokens,
      maxTokens,
      cacheHitPct,
      avgDeltaPerStep: computeAvgDeltaPerStep(parsed.steps),
      stepCount: toNonNeg(parsed.steps.length),
      segments,
      topTools: buildTopTools(parsed.tools),
      recentGrowth: parsed.steps.slice(-MAX_RECENT_GROWTH),
    };
  }

  // Fallback: estimate from T3 projection records belonging to the active core.
  const conversation: BucketAccum = { bytes: 0, tokens: 0 };
  const toolCalls: BucketAccum = { bytes: 0, tokens: 0 };
  const toolOutputs: BucketAccum = { bytes: 0, tokens: 0 };
  const reasoning: BucketAccum = { bytes: 0, tokens: 0 };
  const tools = new Map<string, ToolAccum>();

  for (const msg of input.messages) {
    addText(conversation, msg.text);
  }
  for (const item of input.turnItems) {
    if (
      input.activeProviderThreadId !== null &&
      item.providerThreadId !== null &&
      item.providerThreadId !== input.activeProviderThreadId
    ) {
      continue;
    }
    if (item.type === "reasoning") {
      addText(reasoning, item.text);
    } else if (item.type === "command_execution") {
      addText(toolCalls, item.input);
      addText(toolOutputs, item.output ?? "");
      recordTool(tools, "command", `${item.input} ${item.output ?? ""}`, true);
    } else if (item.type === "dynamic_tool") {
      const name = item.toolName ?? "dynamic_tool";
      const inText = stringifyUnknown(item.input);
      const outText = stringifyUnknown(item.output);
      addText(toolCalls, `${name} ${inText}`);
      addText(toolOutputs, outText);
      recordTool(tools, name, `${inText} ${outText}`, true);
    } else if (item.type === "file_change") {
      const detail = item.diffStr ?? item.newStr ?? item.fileName;
      addText(toolCalls, detail);
      recordTool(tools, "file_change", detail, true);
    } else if (item.type === "file_search") {
      const detail = `${item.pattern ?? ""} ${stringifyUnknown(item.results)}`;
      addText(toolOutputs, detail);
      recordTool(tools, "file_search", detail, true);
    } else if (item.type === "web_search") {
      const detail = `${stringifyUnknown(item.patterns)} ${stringifyUnknown(item.results)}`;
      addText(toolOutputs, detail);
      recordTool(tools, "web_search", detail, true);
    }
  }

  const steps: Array<OrchestrationV2ContextStepGrowth> = [];
  let prevIn: number | null = null;
  let seq = 0;
  for (const turn of activeTurns) {
    const tokens = turn.tokenUsage?.usedTokens ?? turn.tokenUsage?.inputTokens;
    if (tokens === undefined || tokens <= 0) continue;
    seq += 1;
    steps.push({
      stepIndex: seq,
      inputTokens: toNonNeg(tokens),
      deltaTokens: prevIn === null ? 0 : toInt(tokens - prevIn),
      cacheReadTokens:
        turn.tokenUsage?.cachedInputTokens !== undefined
          ? toNonNeg(turn.tokenUsage.cachedInputTokens)
          : null,
    });
    prevIn = tokens;
  }

  const usedTokens = toNonNeg(latestUsage?.usedTokens ?? latestUsage?.inputTokens ?? 0);
  const maxTokens =
    latestUsage?.maxTokens != null
      ? toNonNeg(latestUsage.maxTokens)
      : latestUsage?.effectiveLimitTokens != null
        ? toNonNeg(latestUsage.effectiveLimitTokens)
        : null;
  const cacheHitPct =
    usedTokens > 0 && latestUsage?.cachedInputTokens !== undefined
      ? Math.min(100, Math.round((latestUsage.cachedInputTokens / usedTokens) * 100))
      : null;

  return {
    source: "projection",
    driver: input.driver,
    model: input.model,
    usedTokens,
    maxTokens,
    cacheHitPct,
    avgDeltaPerStep: computeAvgDeltaPerStep(steps),
    stepCount: toNonNeg(steps.length),
    segments: buildSegments({
      totalTokens: usedTokens,
      conversation,
      toolCalls,
      toolOutputs,
      reasoning,
      includeReasoningInContext: reasoning.tokens > 0,
    }),
    topTools: buildTopTools(tools),
    recentGrowth: steps.slice(-MAX_RECENT_GROWTH),
  };
}
