// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses bounded sync file tail reads to avoid loading multi-hundred-MB transcripts into memory.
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
  return trimmed ? trimmed.replace(/^mcp__?t3-code__?/u, "t3:") : "unknown";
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

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
const asStr = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

function forEachJsonLine(raw: string, visit: (obj: Record<string, unknown>) => void): void {
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      visit(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue;
    }
  }
}

function createTranscriptTracker() {
  const tracker = {
    state: resetAccum(),
    latestInputTokens: null as number | null,
    latestCacheReadTokens: null as number | null,
    prevInputTokens: null as number | null,
    stepSeq: 0,
    reset(clearPrev = true) {
      tracker.state = resetAccum();
      if (clearPrev) tracker.prevInputTokens = null;
    },
    recordStep(inputTokens: number, cacheReadTokens: number | null, stepIndex?: number) {
      if (tracker.state.firstStepInputTokens === null) {
        tracker.state.firstStepInputTokens = inputTokens;
      }
      const delta = tracker.prevInputTokens === null ? 0 : inputTokens - tracker.prevInputTokens;
      tracker.state.steps.push({
        stepIndex: stepIndex ?? ++tracker.stepSeq,
        inputTokens,
        deltaTokens: toInt(delta),
        cacheReadTokens,
      });
      tracker.latestInputTokens = inputTokens;
      tracker.latestCacheReadTokens = cacheReadTokens;
      tracker.prevInputTokens = inputTokens;
    },
    finish(source: ParsedTranscriptStats["source"]): ParsedTranscriptStats {
      return {
        source,
        ...tracker.state,
        latestInputTokens: tracker.latestInputTokens,
        latestCacheReadTokens: tracker.latestCacheReadTokens,
      };
    },
  };
  return tracker;
}

function parseAntigravityTranscript(raw: string): ParsedTranscriptStats {
  const t = createTranscriptTracker();
  let pendingToolNames: Array<string> = [];

  forEachJsonLine(raw, (obj) => {
    const type = asStr(obj.type);
    if (type === "USER_INPUT") {
      pendingToolNames = [];
      const userTok = addText(t.state.conversation, stringifyUnknown(obj.content));
      if (t.state.firstStepInputTokens === null) t.state.firstUserTokens += userTok;
      return;
    }

    if (type === "PLANNER_RESPONSE") {
      t.stepSeq += 1;
      const uncachedInput =
        typeof obj.input_tokens === "number" && Number.isFinite(obj.input_tokens)
          ? toNonNeg(obj.input_tokens)
          : null;
      const cacheReadTokens =
        typeof obj.cache_read_tokens === "number" && Number.isFinite(obj.cache_read_tokens)
          ? toNonNeg(obj.cache_read_tokens)
          : null;
      const totalInputTokens =
        uncachedInput !== null || cacheReadTokens !== null
          ? toNonNeg((uncachedInput ?? 0) + (cacheReadTokens ?? 0))
          : null;

      if (
        totalInputTokens !== null &&
        t.prevInputTokens !== null &&
        t.prevInputTokens > 15_000 &&
        totalInputTokens < t.prevInputTokens * 0.65
      ) {
        t.reset(false);
        pendingToolNames = [];
      }
      if (totalInputTokens !== null && totalInputTokens > 0) {
        t.recordStep(
          totalInputTokens,
          cacheReadTokens,
          typeof obj.step_index === "number" ? toNonNeg(obj.step_index) : t.stepSeq,
        );
      }
      if (typeof obj.content === "string" && obj.content.length > 0) {
        addText(t.state.conversation, obj.content);
      }
      if (typeof obj.thinking === "string" && obj.thinking.length > 0) {
        addText(t.state.reasoning, obj.thinking);
      }
      pendingToolNames = [];
      if (Array.isArray(obj.tool_calls)) {
        for (const call of obj.tool_calls) {
          const rec = asRecord(call);
          if (!rec) continue;
          const name = asStr(rec.name, "tool");
          const argsText = stringifyUnknown(rec.args ?? rec.arguments);
          addText(t.state.toolCalls, `${name} ${argsText}`);
          recordTool(t.state.tools, name, argsText, true);
          pendingToolNames.push(name);
        }
      }
      return;
    }

    if (type === "GENERIC" || type.includes("TOOL") || type.includes("COMMAND")) {
      const content = stringifyUnknown(obj.content);
      const attributedName =
        pendingToolNames.shift() ?? (type === "GENERIC" ? "tool_result" : type);
      addText(t.state.toolOutputs, content);
      recordTool(t.state.tools, attributedName, content, false);
    }
  });

  return t.finish("antigravity");
}

function parseClaudeTranscript(raw: string): ParsedTranscriptStats {
  const t = createTranscriptTracker();
  const toolNameById = new Map<string, string>();

  forEachJsonLine(raw, (obj) => {
    const type = asStr(obj.type);
    if (type === "system" && asStr(obj.subtype) === "compact_boundary") {
      t.reset();
      toolNameById.clear();
      return;
    }
    const message = asRecord(obj.message);
    if (!message) return;

    if (type === "assistant") {
      const usage = asRecord(message.usage);
      if (usage) {
        const inputBase = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
        const cacheRead =
          typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
        const cacheCreate =
          typeof usage.cache_creation_input_tokens === "number"
            ? usage.cache_creation_input_tokens
            : 0;
        const totalIn = toNonNeg(inputBase + cacheRead + cacheCreate);
        if (totalIn > 0) t.recordStep(totalIn, toNonNeg(cacheRead));
      }
    }

    const content = message.content;
    if (typeof content === "string") {
      const tok = addText(t.state.conversation, content);
      if (type === "user" && t.state.firstStepInputTokens === null) t.state.firstUserTokens += tok;
      return;
    }
    if (!Array.isArray(content)) return;

    for (const block of content) {
      const b = asRecord(block);
      if (!b) continue;
      const blockType = asStr(b.type);
      if (blockType === "text" && typeof b.text === "string") {
        addText(t.state.conversation, b.text);
      } else if (blockType === "thinking" && typeof b.thinking === "string") {
        addText(t.state.reasoning, b.thinking);
      } else if (blockType === "tool_use") {
        const name = asStr(b.name, "tool");
        if (typeof b.id === "string") toolNameById.set(b.id, name);
        const argsText = stringifyUnknown(b.input);
        addText(t.state.toolCalls, `${name} ${argsText}`);
        recordTool(t.state.tools, name, argsText, true);
      } else if (blockType === "tool_result") {
        const name = toolNameById.get(asStr(b.tool_use_id)) ?? "tool_result";
        const resultText = stringifyUnknown(b.content);
        addText(t.state.toolOutputs, resultText);
        recordTool(t.state.tools, name, resultText, false);
      }
    }
  });

  return t.finish("claudeAgent");
}

function parseCodexTranscript(raw: string): ParsedTranscriptStats {
  const t = createTranscriptTracker();
  const toolNameByCallId = new Map<string, string>();

  forEachJsonLine(raw, (obj) => {
    const type = asStr(obj.type);
    const payload = asRecord(obj.payload);
    if (!payload) return;
    const payloadType = asStr(payload.type);

    if (type === "event_msg" && payloadType === "context_compacted") {
      t.reset();
      toolNameByCallId.clear();
      return;
    }

    if (type === "event_msg" && payloadType === "token_count") {
      const lastUsage = asRecord(asRecord(payload.info)?.last_token_usage);
      if (lastUsage && typeof lastUsage.input_tokens === "number" && lastUsage.input_tokens > 0) {
        const inputTokens = toNonNeg(lastUsage.input_tokens);
        const cacheRead =
          typeof lastUsage.cached_input_tokens === "number"
            ? toNonNeg(lastUsage.cached_input_tokens)
            : null;
        if (inputTokens !== t.prevInputTokens) t.recordStep(inputTokens, cacheRead);
      }
      return;
    }

    if (type !== "response_item") return;

    if (payloadType === "message") {
      const role = asStr(payload.role);
      if (role === "developer" || role === "system") return;
      addText(t.state.conversation, stringifyUnknown(payload.content));
    } else if (payloadType === "reasoning") {
      addText(t.state.reasoning, stringifyUnknown(payload.summary ?? payload.content));
    } else if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      const name = asStr(payload.name, "tool");
      if (typeof payload.call_id === "string") toolNameByCallId.set(payload.call_id, name);
      const argsText = stringifyUnknown(payload.arguments ?? payload.input);
      addText(t.state.toolCalls, `${name} ${argsText}`);
      recordTool(t.state.tools, name, argsText, true);
    } else if (
      payloadType === "function_call_output" ||
      payloadType === "custom_tool_call_output"
    ) {
      const name = toolNameByCallId.get(asStr(payload.call_id)) ?? "tool_output";
      const outText = stringifyUnknown(payload.output);
      addText(t.state.toolOutputs, outText);
      recordTool(t.state.tools, name, outText, false);
    }
  });

  return t.finish("codex");
}

function buildSegments(input: {
  readonly totalTokens: number;
  readonly inferredBaseCapTokens?: number | null | undefined;
  readonly conversation: BucketAccum;
  readonly toolCalls: BucketAccum;
  readonly toolOutputs: BucketAccum;
  readonly reasoning: BucketAccum;
}): ReadonlyArray<OrchestrationV2ContextSegment> {
  const rawBuckets: Array<{
    readonly key: OrchestrationV2ContextSegmentKey;
    tokens: number;
    bytes: number;
  }> = [
    { key: "tool_outputs", tokens: input.toolOutputs.tokens, bytes: input.toolOutputs.bytes },
    { key: "tool_calls", tokens: input.toolCalls.tokens, bytes: input.toolCalls.bytes },
    { key: "reasoning", tokens: input.reasoning.tokens, bytes: input.reasoning.bytes },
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
  const activeTurns = input.providerTurns
    .filter(
      (turn) =>
        input.activeProviderThreadId === null ||
        turn.providerThreadId === input.activeProviderThreadId,
    )
    .toSorted((a, b) =>
      (a.tokenUsage?.updatedAt ?? "").localeCompare(b.tokenUsage?.updatedAt ?? ""),
    );
  const latestUsage = activeTurns.findLast((turn) => turn.tokenUsage)?.tokenUsage ?? null;

  let stats:
    | (Omit<ParsedTranscriptStats, "source"> & {
        readonly source: OrchestrationV2ThreadContextBreakdown["source"];
      })
    | null = null;

  if (input.transcriptPath) {
    const raw = readBoundedTextSync(input.transcriptPath);
    if (raw) {
      stats =
        input.driver === "antigravity"
          ? parseAntigravityTranscript(raw)
          : input.driver === "claudeAgent"
            ? parseClaudeTranscript(raw)
            : input.driver === "codex"
              ? parseCodexTranscript(raw)
              : null;
    }
  }

  if (!stats) {
    const t = createTranscriptTracker();
    for (const msg of input.messages) addText(t.state.conversation, msg.text);
    for (const item of input.turnItems) {
      if (
        input.activeProviderThreadId !== null &&
        item.providerThreadId !== null &&
        item.providerThreadId !== input.activeProviderThreadId
      ) {
        continue;
      }
      if (item.type === "reasoning") {
        addText(t.state.reasoning, item.text);
      } else if (item.type === "command_execution") {
        addText(t.state.toolCalls, item.input);
        addText(t.state.toolOutputs, item.output ?? "");
        recordTool(t.state.tools, "command", `${item.input} ${item.output ?? ""}`, true);
      } else if (item.type === "dynamic_tool") {
        const name = item.toolName ?? "dynamic_tool";
        const inText = stringifyUnknown(item.input);
        const outText = stringifyUnknown(item.output);
        addText(t.state.toolCalls, `${name} ${inText}`);
        addText(t.state.toolOutputs, outText);
        recordTool(t.state.tools, name, `${inText} ${outText}`, true);
      } else if (item.type === "file_change") {
        const detail = item.diffStr ?? item.newStr ?? item.fileName;
        addText(t.state.toolCalls, detail);
        recordTool(t.state.tools, "file_change", detail, true);
      } else if (item.type === "file_search" || item.type === "web_search") {
        const detail =
          item.type === "file_search"
            ? `${item.pattern ?? ""} ${stringifyUnknown(item.results)}`
            : `${stringifyUnknown(item.patterns)} ${stringifyUnknown(item.results)}`;
        addText(t.state.toolOutputs, detail);
        recordTool(t.state.tools, item.type, detail, true);
      }
    }
    for (const turn of activeTurns) {
      const tokens = turn.tokenUsage?.usedTokens ?? turn.tokenUsage?.inputTokens;
      if (tokens === undefined || tokens <= 0) continue;
      t.recordStep(
        toNonNeg(tokens),
        turn.tokenUsage?.cachedInputTokens !== undefined
          ? toNonNeg(turn.tokenUsage.cachedInputTokens)
          : null,
      );
    }
    stats = {
      source: "projection",
      ...t.state,
      firstStepInputTokens: null,
      latestInputTokens: null,
      latestCacheReadTokens: null,
    };
  }

  const usedTokens = toNonNeg(
    stats.latestInputTokens ?? latestUsage?.usedTokens ?? latestUsage?.inputTokens ?? 0,
  );
  const maxTokens =
    latestUsage?.maxTokens != null
      ? toNonNeg(latestUsage.maxTokens)
      : latestUsage?.effectiveLimitTokens != null
        ? toNonNeg(latestUsage.effectiveLimitTokens)
        : null;
  const cacheRead = stats.latestCacheReadTokens ?? latestUsage?.cachedInputTokens ?? null;
  const cacheHitPct =
    usedTokens > 0 && cacheRead !== null
      ? Math.min(100, Math.round((cacheRead / usedTokens) * 100))
      : null;
  const inferredBaseCapTokens =
    stats.firstStepInputTokens !== null
      ? Math.max(0, stats.firstStepInputTokens - stats.firstUserTokens)
      : null;

  return {
    source: stats.source,
    driver: input.driver,
    model: input.model,
    usedTokens,
    maxTokens,
    cacheHitPct,
    avgDeltaPerStep: computeAvgDeltaPerStep(stats.steps),
    stepCount: toNonNeg(stats.steps.length),
    segments: buildSegments({
      totalTokens: usedTokens,
      inferredBaseCapTokens,
      conversation: stats.conversation,
      toolCalls: stats.toolCalls,
      toolOutputs: stats.toolOutputs,
      reasoning: stats.reasoning,
    }),
    topTools: buildTopTools(stats.tools),
    recentGrowth: stats.steps.slice(-MAX_RECENT_GROWTH),
  };
}
