// oxlint-disable effecttsgo/node-builtin-import -- Incremental tail scan of Claude JSONL files uses fs open/read/stat.

/**
 * Custom context-guardian background worker started by `custom/serverCustom.ts` (`layerCustomWorkers`).
 * Listens to `OrchestratorV2.streamDomainEvents` for completed runs, tracks active images and token usage,
 * publishes telemetry via `updateProviderThreadContextTelemetry`, and runs staged aux-model evaluations
 * to dispatch `/compact` or surface compaction advice without touching upstream orchestration loops.
 */
import * as NodeFS from "node:fs";
import type * as C from "@t3tools/contracts";
import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  isListedThreadLineage,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { completeAuxText, extractJsonObject } from "../auxModel/AuxModelRouter.ts";
import { readContextPolicySync, type ContextPolicyConfig } from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NS from "./NativeCoreStorage.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export type ContextGuardianEvaluateFn = typeof defaultEvaluate;
type EvalCfg = ContextPolicyConfig["context"]["evaluation"];
type ActiveImageStats = {
  readonly count: number;
  readonly bytes: number;
  readonly timestampsMs: ReadonlyArray<number>;
  readonly sessionFileBytes?: number;
};
type ClaudeCursor = {
  filePath: string;
  byteOffset: number;
  count: number;
  bytes: number;
  timestampsMs: number[];
};
type GuardianRecords = Pick<
  C.OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

// Per-native-session byte cursors allow incremental tail scans of Claude JSONL transcripts.
const claudeCursors = new Map<string, ClaudeCursor>();
const CHUNK = 4 * 1024 * 1024;
const BASE64_IMG_RE = /"type"\s*:\s*"base64"|"media_type"\s*:\s*"image\//u;
const COMPACT_RE = /"subtype"\s*:\s*"compact_boundary"/u;
const TS_RE = /"timestamp"\s*:\s*"([^"]+)"/u;
const DATA_RE = /"data"\s*:\s*"([A-Za-z0-9+/=]{64,})"/gu;
const VALID_DECISIONS = new Set([
  "auto_compact",
  "suggest_compact",
  "suggest_new_thread",
  "wait",
] as const);
const WORK_TOOLS = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);
const COMPACT_DRIVERS = new Set(["claudeAgent", "antigravity", "codex", "opencode", "pi"]);
const ACTIVE_STATUSES = new Set(["queued", "running", "starting", "preparing"]);
const GUARD_TABLES = [
  "runs",
  "messages",
  "providerThreads",
  "providerTurns",
  "runtimeRequests",
  "turnItems",
  "contextTransfers",
] as const;
const EVAL_PROMPT = `你是一个严苛的编码 Agent 上下文管家。你的任务是根据给定会话的量化指标和对话轨迹（无代码 diff 和图片二进制），判断当前是否适合压缩上下文（/compact）或新开线程。

判断原则：
1. 如果最后一轮存在未修复的报错、刚提出下一步待办还没做、或正在反复对照最近 1-2 轮的截图调试同一个问题，必须输出 decision="wait" 且 stageCompleted=false、imagesObsolete=false。
2. 只有当明显已经完成一个独立的子任务/验收闭环（例如测试通过、修改已确认完成、问题已回答完毕），才允许 stageCompleted=true。
3. 只有当活跃图片主要产生于较早轮次（且最近几轮已转为纯文字/代码收尾或已通过验收，不再需要回看旧图细节）时，才允许 imagesObsolete=true。
4. decision 说明：
   - "auto_compact": 非常明确已经阶段收口或旧图已过时，可以安全自动执行 /compact（仅在 confidence >= 0.85 时选择）。
   - "suggest_compact": 倾向于可以压缩，但不够确定或可能仍需用户确认。
   - "suggest_new_thread": 大阶段已彻底完结且上下文/历史文件包袱很重，建议写摘要新开线程。
   - "wait": 仍在活跃工作闭环中，不应打断。

严格只返回一个 JSON 对象（不要 Markdown 围栏以外的任何多余文字）：
{"stageCompleted":boolean,"imagesObsolete":boolean,"decision":"auto_compact"|"suggest_compact"|"suggest_new_thread"|"wait","confidence":0.0-1.0,"reason":"不超过40字的简体中文具体理由"}`;

function applyLineImages(c: ClaudeCursor, line: string, fallbackTs: number) {
  if (!line.trim()) return;
  if (COMPACT_RE.test(line)) {
    [c.count, c.bytes, c.timestampsMs] = [0, 0, []];
    return;
  }
  if (!BASE64_IMG_RE.test(line) || !line.includes('"image/')) return;
  let [count, bytes] = [0, 0];
  for (const m of line.matchAll(DATA_RE))
    if (m[1]) [count, bytes] = [count + 1, bytes + Math.round((m[1].length * 3) / 4)];
  if (count === 0) [count, bytes] = [1, Math.round((line.length * 3) / 4)];
  const parsed = Date.parse(TS_RE.exec(line)?.[1] ?? "");
  const ts = Number.isFinite(parsed) ? parsed : fallbackTs;
  [c.count, c.bytes] = [c.count + count, c.bytes + bytes];
  for (let i = 0; i < count; i += 1) c.timestampsMs.push(ts);
}

// Cold-start backwards from EOF in 4 MB chunks until the last compact_boundary.
function findStartFromTail(fd: number, size: number) {
  const buf = Buffer.allocUnsafe(CHUNK);
  let [pos, carry] = [size, ""];
  while (pos > 0) {
    const n = Math.min(CHUNK, pos);
    pos -= n;
    NodeFS.readSync(fd, buf, 0, n, pos);
    const text = buf.subarray(0, n).toString("utf8") + carry;
    const idx = text.lastIndexOf('"compact_boundary"');
    if (idx >= 0) {
      const nl = text.lastIndexOf("\n", idx);
      return pos + Buffer.byteLength(nl >= 0 ? text.slice(0, nl + 1) : "", "utf8");
    }
    carry = text.slice(0, Math.min(256, text.length));
  }
  return 0;
}

export function scanClaudeSessionImages(
  nativeSessionId: string,
  explicitFilePath?: string,
): ActiveImageStats | null {
  let c = claudeCursors.get(nativeSessionId);
  if (!c) {
    const filePath =
      explicitFilePath ??
      NS.resolveNativeCoreTranscriptPathSync({ driver: "claudeAgent", nativeId: nativeSessionId });
    if (!filePath) return null;
    claudeCursors.set(
      nativeSessionId,
      (c = { filePath, byteOffset: 0, count: 0, bytes: 0, timestampsMs: [] }),
    );
  }
  const stat = NS.statSafe(c.filePath);
  if (!stat) {
    claudeCursors.delete(nativeSessionId);
    return null;
  }
  // File shrink indicates transcript rewind or truncation; reset cursor and rescan from start.
  if (stat.size < c.byteOffset) [c.byteOffset, c.count, c.bytes, c.timestampsMs] = [0, 0, 0, []];
  const snap = (): ActiveImageStats => ({
    count: c.count,
    bytes: c.bytes,
    timestampsMs: [...c.timestampsMs],
    sessionFileBytes: stat.size,
  });
  if (stat.size === c.byteOffset) return snap();
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(c.filePath, "r");
    let off =
      c.byteOffset === 0 && stat.size > CHUNK ? findStartFromTail(fd, stat.size) : c.byteOffset;
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1024, stat.size - off)));
    let rem = "";
    while (off < stat.size) {
      const read = NodeFS.readSync(fd, buf, 0, Math.min(buf.length, stat.size - off), off);
      if (read <= 0) break;
      off += read;
      const lines = (rem + buf.subarray(0, read).toString("utf8")).split("\n");
      rem = lines.pop() ?? "";
      for (const line of lines) applyLineImages(c, line, stat.mtimeMs);
    }
    applyLineImages(c, rem, stat.mtimeMs);
    c.byteOffset = stat.size;
    return snap();
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {}
    }
  }
}

export function inspectActiveThreadImages(input: {
  readonly providerThread: Pick<C.OrchestrationV2ProviderThread, "id" | "driver"> & {
    readonly nativeThreadRef?: C.OrchestrationV2ProviderThread["nativeThreadRef"];
  };
  readonly messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<C.OrchestrationV2TurnItem>;
  readonly runs?: ReadonlyArray<Pick<C.OrchestrationV2Run, "id" | "providerThreadId">>;
}): ActiveImageStats {
  if (input.providerThread.driver === "claudeAgent") {
    const nid = NS.resolveNativeId(input.providerThread);
    const scanned = nid ? scanClaudeSessionImages(nid) : null;
    if (scanned) return scanned;
  }
  const compactedAt = NS.latestCompactionAtMs(input.turnItems);
  const runCore = input.runs ? new Map(input.runs.map((r) => [r.id, r.providerThreadId])) : null;
  let [count, bytes] = [0, 0];
  const timestampsMs: number[] = [];
  for (const m of input.messages) {
    const ts = m.createdAt.epochMilliseconds;
    if (m.role !== "user" || ts <= compactedAt) continue;
    const coreId = runCore && m.runId !== null ? runCore.get(m.runId) : undefined;
    if (coreId != null && coreId !== input.providerThread.id) continue;
    for (const att of m.attachments ?? []) {
      if (att.type !== "image") continue;
      [count, bytes] = [count + 1, bytes + (att.sizeBytes ?? 120_000)];
      timestampsMs.push(ts);
    }
  }
  return { count, bytes, timestampsMs };
}

const clip = (text: string, max: number) => {
  const s = text.replace(/\s+/gu, " ").trim();
  const h = Math.floor(max * 0.6);
  return s.length <= max ? s : `${s.slice(0, h)} ... ${s.slice(-(max - h - 5))}`;
};

function buildDigest(
  usedTokens: number,
  limitTokens: number,
  idleMin: number,
  images: ActiveImageStats,
  rec: Pick<GuardianRecords, "runs" | "messages" | "turnItems">,
  nowMs: number,
) {
  const ageMin = (ts: number) => Math.max(0, Math.round((nowMs - ts) / 60_000));
  const epochStart = NS.latestCompactionAtMs(rec.turnItems);
  const epochRuns = rec.runs
    .filter(
      (r) =>
        r.status !== "rolled_back" &&
        (r.completedAt?.epochMilliseconds ?? r.requestedAt.epochMilliseconds) > epochStart,
    )
    .toSorted((a, b) => a.ordinal - b.ordinal);
  const byRun = <T extends { readonly runId: string | null }>(xs: ReadonlyArray<T>) => {
    const m = new Map<string, T[]>();
    for (const x of xs) if (x.runId) m.set(x.runId, [...(m.get(x.runId) ?? []), x]);
    return m;
  };
  const [msgsByRun, itemsByRun] = [byRun(rec.messages), byRun(rec.turnItems)];
  const recentStart = Math.max(0, epochRuns.length - 6);
  const cutoff =
    epochRuns.length >= 3
      ? (epochRuns[epochRuns.length - 3]?.requestedAt.epochMilliseconds ?? nowMs)
      : 0;

  let imgText = "0 张";
  if (images.count > 0) {
    let [recent, older, oldest, newest] = [0, 0, 0, Infinity];
    for (const ts of images.timestampsMs) {
      const age = ageMin(ts);
      [oldest, newest] = [Math.max(oldest, age), Math.min(newest, age)];
      if (ts >= cutoff) recent += 1;
      else older += 1;
    }
    imgText = `共 ${images.count} 张 (~${(images.bytes / 1_048_576).toFixed(2)} MB/轮)；较早轮次 ${older} 张、近 3 轮 ${recent} 张（最早 ${oldest}m前，最新 ${Number.isFinite(newest) ? `${newest}m前` : "未知"}）`;
  }

  const lines = [
    "=== 量化仪表盘 ===",
    `Tokens: ${usedTokens.toLocaleString("en-US")} / ${limitTokens.toLocaleString("en-US")} (${Math.round((usedTokens / Math.max(1, limitTokens)) * 100)}%)`,
    `当前空闲时长: ${idleMin.toFixed(1)} 分钟`,
    `活跃图片分布: ${imgText}`,
    ...(images.sessionFileBytes !== undefined
      ? [`会话文件总大小: ${(images.sessionFileBytes / 1_048_576).toFixed(1)} MB`]
      : []),
    `本周期已完成轮次: ${epochRuns.length}`,
    "",
    "=== 本周期对话轨迹 ===",
  ];

  for (let i = Math.max(0, recentStart - 16); i < epochRuns.length; i += 1) {
    const run = epochRuns[i]!;
    const [msgs, items] = [msgsByRun.get(run.id) ?? [], itemsByRun.get(run.id) ?? []];
    const uMsg = msgs.find((m) => m.role === "user")?.text ?? "";
    const aMsg = msgs.findLast((m) => m.role === "assistant" && !m.notification)?.text ?? "";
    const age = ageMin(run.completedAt?.epochMilliseconds ?? run.requestedAt.epochMilliseconds);
    if (i < recentStart) {
      const tools = items.filter((it) => WORK_TOOLS.has(it.type));
      lines.push(
        `[Turn #${run.ordinal}, ${age}m前] User: ${clip(uMsg, 140)} | Tools: ${tools.length}(fail:${tools.filter((t) => t.status === "failed").length}) | Assistant: ${clip(aMsg, 180)}`,
      );
    } else {
      const last = i === epochRuns.length - 1;
      const cmds = items.filter((it) => it.type === "command_execution");
      lines.push(
        `[Recent Turn #${run.ordinal}${last ? " (LATEST)" : ""}, ${age}m前, status=${run.status}, cmds=${cmds.length}(fail:${cmds.filter((c) => c.status === "failed").length}), edits=${items.filter((it) => it.type === "file_change").length}]`,
        `User: ${clip(uMsg, last ? 1000 : 600)}`,
        `Assistant: ${clip(aMsg, last ? 1800 : 800)}`,
      );
    }
  }
  return lines.join("\n");
}

async function defaultEvaluate(input: {
  readonly stateDir: string | undefined;
  readonly digest: string;
}) {
  const { text, model } = await completeAuxText(input.stateDir, {
    profile: "decision",
    system: EVAL_PROMPT,
    messages: [{ role: "user", content: input.digest }],
    maxTokens: 1024,
  });
  const p = extractJsonObject(text);
  if (!p) return null;
  const conf = Number(p.confidence);
  type Decision = "auto_compact" | "suggest_compact" | "suggest_new_thread" | "wait";
  return {
    stageCompleted: Boolean(p.stageCompleted),
    imagesObsolete: Boolean(p.imagesObsolete),
    decision: VALID_DECISIONS.has(p.decision as Decision)
      ? (p.decision as Decision)
      : ("wait" as const),
    confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0,
    reason:
      typeof p.reason === "string" && p.reason.trim()
        ? p.reason.trim().slice(0, 200)
        : "上下文已接近阈值",
    model,
  };
}

// Guard against interrupting live work: skips non-listed, snoozed, settled, or rollover runs,
// pending runtime requests/merge-backs, and background work (ignoring app-owned subagents).
function isIdleCompactable(rec: GuardianRecords, nowMs: number) {
  const t = rec.thread;
  if (
    t.deletedAt !== null ||
    t.archivedAt !== null ||
    t.settledAt !== null ||
    t.settledOverride === "settled" ||
    (t.snoozedUntil != null && DateTime.toEpochMillis(t.snoozedUntil) > nowMs) ||
    !isListedThreadLineage(t.lineage)
  )
    return null;
  const latest = rec.runs
    .filter((r) => r.status !== "cancelled" || r.startedAt !== null)
    .reduce<C.OrchestrationV2Run | null>((a, r) => (!a || r.ordinal > a.ordinal ? r : a), null);
  const run = latest?.status === "completed" && latest.completedAt !== null ? latest : null;
  if (
    !run ||
    run.rolloverKind !== undefined ||
    rec.runs.some((r) => ACTIVE_STATUSES.has(r.status)) ||
    rec.runtimeRequests.some((r) => r.status === "pending") ||
    rec.contextTransfers.some(
      (x) => x.type === "merge_back" && x.targetThreadId === t.id && x.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun: run,
      runs: rec.runs,
      providerThreads: rec.providerThreads,
      turnItems: rec.turnItems.filter((i) => i.type !== "subagent" || i.origin !== "app_owned"),
      activeProviderThreadId: t.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const pt = rec.providerThreads.find((p) => p.id === t.activeProviderThreadId);
  if (
    !pt ||
    pt.id !== run.providerThreadId ||
    pt.providerInstanceId !== t.providerInstanceId ||
    run.providerInstanceId !== t.providerInstanceId
  )
    return null;
  const uMsg = rec.messages.find((m) => m.id === run.userMessageId);
  return {
    run,
    providerThread: pt,
    usedTokens:
      NS.latestTurnUsage(rec.providerTurns, pt.id)?.usedTokens ?? pt.contextUsage?.usedTokens ?? 0,
    isCompactRun: uMsg !== undefined && /^\/compact(?:\s|$)/iu.test(uMsg.text.trim()),
  };
}

class EvalFailedError extends Schema.TaggedError<EvalFailedError>()(
  "ContextEvaluationFailedError",
  {
    cause: Schema.Unknown,
  },
) {}

export const make = Effect.fn("ContextGuardianService.make")(function* (options?: {
  readonly evaluate?: ContextGuardianEvaluateFn;
  readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const evaluateFn = options?.evaluate ?? defaultEvaluate;
  const readPolicy = options?.readPolicy ?? readContextPolicySync;
  const lastEvalAt = new Map<C.ThreadId, number>();
  const loadRecords = (tid: C.ThreadId) => projections.getThreadRecords(tid, GUARD_TABLES, {});

  const publishTelemetry = (
    threadId: C.ThreadId,
    providerThreadId: C.ProviderThreadId,
    images: ActiveImageStats,
    policy: ContextPolicyConfig,
    compactionAdvice?: C.ContextCompactionAdvice | null,
  ) => {
    const { hardAutoCompactTokens: _h, evaluation: _e, ...metricThresholds } = policy.context;
    return orchestrator
      .updateProviderThreadContextTelemetry({
        threadId,
        providerThreadId,
        activeImageCount: images.count,
        activeImageBytes: images.bytes,
        effectiveLimitTokens: policy.context.defaultLimitTokens,
        metricThresholds,
        ...(compactionAdvice !== undefined ? { compactionAdvice } : {}),
      })
      .pipe(Effect.ignore);
  };
  const dispatchCompact = (threadId: C.ThreadId, runId: C.RunId, tag: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:context-guardian:${tag}:${threadId}:${runId}`),
      messageId: MessageId.make(`context-guardian:${tag}:${threadId}:${runId}`),
      threadId,
      text: IDLE_COMPACTION_TEXT,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "start_immediately" },
    });

  const guardThreadAfterRun = Effect.fn("ContextGuardianService.guardThreadAfterRun")(
    function* (threadId: C.ThreadId, completedRunId: C.RunId) {
      const curSettings = yield* settings.getSettings;
      const initial = yield* loadRecords(threadId);
      if (
        !resolveProjectProviderInstanceEnabled(
          curSettings,
          initial.thread.projectId,
          initial.thread.providerInstanceId,
        )
      )
        return;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const state = isIdleCompactable(initial, nowMs);
      if (!state || state.run.id !== completedRunId) return;

      const policy = readPolicy(config.stateDir);
      const images = inspectActiveThreadImages({
        providerThread: state.providerThread,
        ...initial,
      });
      yield* publishTelemetry(
        threadId,
        state.providerThread.id,
        images,
        policy,
        state.isCompactRun ? null : undefined,
      );
      if (state.isCompactRun) return void lastEvalAt.delete(threadId);
      if (!COMPACT_DRIVERS.has(state.providerThread.driver)) return;
      if (state.usedTokens >= policy.context.hardAutoCompactTokens)
        return void (yield* dispatchCompact(threadId, completedRunId, "hard-limit"));

      let cur = { p: policy, rec: initial, used: state.usedTokens, img: images, tsMs: nowMs };
      const runEval = Effect.fn("ContextGuardianService.runSemanticEvaluation")(function* (
        mode: "immediate_images" | "short_idle" | "long_idle",
        idleMin: number,
      ) {
        const cfg = cur.p.context.evaluation;
        if (
          !cfg.enabled ||
          (mode !== "long_idle" &&
            cur.tsMs - (lastEvalAt.get(threadId) ?? 0) < cfg.cooldownMinutes * 60_000)
        )
          return false;
        const digest = buildDigest(
          cur.used,
          cur.p.context.defaultLimitTokens,
          idleMin,
          cur.img,
          cur.rec,
          cur.tsMs,
        );
        const ev = yield* Effect.tryPromise({
          try: () => evaluateFn({ stateDir: config.stateDir, digest }),
          catch: (cause) => new EvalFailedError({ cause }),
        }).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("context guardian evaluation failed", { threadId, mode, cause }),
          ),
          Effect.orElseSucceed(() => null),
        );
        lastEvalAt.set(threadId, cur.tsMs);
        if (!ev) return false;
        const freshNow = yield* DateTime.now;
        const fresh = isIdleCompactable(
          yield* loadRecords(threadId),
          DateTime.toEpochMillis(freshNow),
        );
        if (!fresh || fresh.run.id !== completedRunId || fresh.isCompactRun) return false;

        // Require high-confidence auto_compact plus stage-specific justification: obsolete images for
        // immediate/short-idle tiers, or explicit stageCompleted for long-idle; lower certainty becomes UI advice.
        const auto =
          ev.confidence >= cfg.minConfidenceAutoCompact &&
          ev.decision === "auto_compact" &&
          ((mode === "immediate_images" && ev.imagesObsolete) ||
            (mode === "short_idle" &&
              ev.imagesObsolete &&
              (cur.img.count >= cfg.shortIdleMinImages ||
                cur.img.bytes >= cfg.shortIdleMinImageBytes)) ||
            (mode === "long_idle" && ev.stageCompleted));
        if (auto) {
          yield* orchestrator
            .updateProviderThreadContextTelemetry({
              threadId,
              providerThreadId: fresh.providerThread.id,
              compactionAdvice: null,
            })
            .pipe(Effect.ignore);
          yield* dispatchCompact(threadId, completedRunId, mode);
          return true;
        }
        const decision =
          ev.decision === "suggest_new_thread"
            ? ("suggest_new_thread" as const)
            : ev.decision === "suggest_compact" || ev.decision === "auto_compact"
              ? ("suggest_compact" as const)
              : null;
        yield* publishTelemetry(
          threadId,
          fresh.providerThread.id,
          cur.img,
          cur.p,
          decision
            ? { decision, reason: ev.reason, updatedAt: DateTime.formatIso(freshNow) }
            : null,
        );
        return false;
      });

      const shortMs = policy.context.evaluation.shortIdleMinutes * 60_000;
      const stages: ReadonlyArray<
        readonly [
          "immediate_images" | "short_idle" | "long_idle",
          () => number,
          (u: number, i: ActiveImageStats, e: EvalCfg) => boolean,
          (e: EvalCfg) => number,
        ]
      > = [
        [
          "immediate_images",
          () => 0,
          (_, i, e) => i.count >= e.immediateMinImages || i.bytes >= e.immediateMinImageBytes,
          () => 0,
        ],
        [
          "short_idle",
          () => shortMs,
          (u, i, e) =>
            u >= e.shortIdleMinTokens ||
            i.count >= e.shortIdleMinImages ||
            i.bytes >= e.shortIdleMinImageBytes,
          (e) => e.shortIdleMinutes,
        ],
        [
          "long_idle",
          () => readPolicy(config.stateDir).context.evaluation.longIdleMinutes * 60_000 - shortMs,
          (u, i, e) => u >= e.longIdleMinTokens || i.count >= e.longIdleMinImages,
          (e) => e.longIdleMinutes,
        ],
      ];

      for (const [mode, getWait, check, idle] of stages) {
        if (mode !== "immediate_images") {
          const waitMs = getWait();
          if (waitMs <= 0) continue;
          yield* Effect.sleep(Duration.millis(waitMs));
          const rec = yield* loadRecords(threadId);
          const tsMs = DateTime.toEpochMillis(yield* DateTime.now);
          const st = isIdleCompactable(rec, tsMs);
          if (!st || st.run.id !== completedRunId || st.isCompactRun) return;
          cur = {
            p: readPolicy(config.stateDir),
            rec,
            used: st.usedTokens,
            img: inspectActiveThreadImages({ providerThread: st.providerThread, ...rec }),
            tsMs,
          };
        }
        const e = cur.p.context.evaluation;
        if (check(cur.used, cur.img, e) && (yield* runEval(mode, idle(e)))) return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("context guardian skipped", { threadId, cause })),
      ),
  );

  return {
    start: Effect.fn("ContextGuardianService.start")(function* () {
      // Keyed by threadId so a new completed run supersedes and interrupts any sleeping idle timer.
      const timers = yield* FiberMap.make<C.ThreadId>();
      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (e) =>
          e.type === "run.updated" && e.payload.status === "completed"
            ? FiberMap.run(timers, e.threadId, guardThreadAfterRun(e.threadId, e.payload.id))
            : Effect.void,
        ),
      );
    }),
  };
});
