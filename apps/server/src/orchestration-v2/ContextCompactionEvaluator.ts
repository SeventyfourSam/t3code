import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { completeAuxText, extractJsonObject } from "../auxModel/AuxModelRouter.ts";
import type { ActiveImageStats } from "./ActiveImageTracker.ts";

export interface CompactionEvaluationResult {
  readonly stageCompleted: boolean;
  readonly imagesObsolete: boolean;
  readonly decision: "auto_compact" | "suggest_compact" | "suggest_new_thread" | "wait";
  readonly confidence: number;
  readonly reason: string;
  readonly model: string;
}

const SYSTEM_PROMPT = `你是一个严苛的编码 Agent 上下文管家。你的任务是根据给定会话的量化指标和对话轨迹（无代码 diff 和图片二进制），判断当前是否适合压缩上下文（/compact）或新开线程。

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

function clip(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/gu, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head - 5;
  return `${cleaned.slice(0, head)} ... ${cleaned.slice(-tail)}`;
}

function summarizeImageBuckets(
  images: ActiveImageStats,
  nowMs: number,
  recentCutoffMs: number,
): string {
  if (images.count === 0) return "0 张";
  let recentCount = 0;
  let olderCount = 0;
  let oldestMin = 0;
  let newestMin = Number.POSITIVE_INFINITY;
  for (const ts of images.timestampsMs) {
    const ageMin = Math.max(0, Math.round((nowMs - ts) / 60_000));
    if (ageMin > oldestMin) oldestMin = ageMin;
    if (ageMin < newestMin) newestMin = ageMin;
    if (ts >= recentCutoffMs) recentCount += 1;
    else olderCount += 1;
  }
  const mb = (images.bytes / (1024 * 1024)).toFixed(2);
  const newestLabel = Number.isFinite(newestMin) ? `${newestMin}m前` : "未知";
  return `共 ${images.count} 张 (~${mb} MB/轮)；较早轮次 ${olderCount} 张、近 3 轮 ${recentCount} 张（最早 ${oldestMin}m前，最新 ${newestLabel}）`;
}

export function buildCompactionDigest(input: {
  readonly usedTokens: number;
  readonly limitTokens: number;
  readonly idleMinutes: number;
  readonly images: ActiveImageStats;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly nowMs: number;
}): string {
  // Find latest completed compaction timestamp so we only digest the current epoch.
  let epochStartMs = 0;
  for (const item of input.turnItems) {
    if (item.type === "compaction" && item.status === "completed") {
      const ts = item.completedAt?.epochMilliseconds ?? item.updatedAt.epochMilliseconds;
      if (ts > epochStartMs) epochStartMs = ts;
    }
  }

  const epochRuns = input.runs
    .filter(
      (run) =>
        run.status !== "rolled_back" &&
        (run.completedAt?.epochMilliseconds ?? run.requestedAt.epochMilliseconds) > epochStartMs,
    )
    .toSorted((a, b) => a.ordinal - b.ordinal);

  const messagesByRun = new Map<string, OrchestrationV2ConversationMessage[]>();
  for (const msg of input.messages) {
    if (!msg.runId) continue;
    const list = messagesByRun.get(msg.runId) ?? [];
    list.push(msg);
    messagesByRun.set(msg.runId, list);
  }

  const itemsByRun = new Map<string, OrchestrationV2TurnItem[]>();
  for (const item of input.turnItems) {
    if (!item.runId) continue;
    const list = itemsByRun.get(item.runId) ?? [];
    list.push(item);
    itemsByRun.set(item.runId, list);
  }

  const recentStartIdx = Math.max(0, epochRuns.length - 6);
  const recent3CutoffMs =
    epochRuns.length >= 3
      ? (epochRuns[epochRuns.length - 3]?.requestedAt.epochMilliseconds ?? input.nowMs)
      : 0;

  const lines: string[] = [
    "=== 量化仪表盘 ===",
    `Tokens: ${input.usedTokens.toLocaleString("en-US")} / ${input.limitTokens.toLocaleString("en-US")} (${Math.round((input.usedTokens / Math.max(1, input.limitTokens)) * 100)}%)`,
    `当前空闲时长: ${input.idleMinutes.toFixed(1)} 分钟`,
    `活跃图片分布: ${summarizeImageBuckets(input.images, input.nowMs, recent3CutoffMs)}`,
    ...(input.images.sessionFileBytes !== undefined
      ? [`会话文件总大小: ${(input.images.sessionFileBytes / (1024 * 1024)).toFixed(1)} MB`]
      : []),
    `本周期已完成轮次: ${epochRuns.length}`,
    "",
    "=== 本周期对话轨迹 ===",
  ];

  // Keep up to 16 earlier turns summarized + last 6 turns high-fidelity.
  const earlierRuns = epochRuns.slice(Math.max(0, recentStartIdx - 16), recentStartIdx);
  for (const run of earlierRuns) {
    const msgs = messagesByRun.get(run.id) ?? [];
    const userMsg = msgs.find((m) => m.role === "user")?.text ?? "";
    const assistantMsg =
      msgs.findLast((m) => m.role === "assistant" && !m.notification)?.text ?? "";
    const tools = (itemsByRun.get(run.id) ?? []).filter((item) =>
      ["command_execution", "file_change", "file_search", "web_search", "subagent"].includes(
        item.type,
      ),
    );
    const failedTools = tools.filter((t) => t.status === "failed").length;
    const ageMin = Math.max(
      0,
      Math.round(
        (input.nowMs - (run.completedAt?.epochMilliseconds ?? run.requestedAt.epochMilliseconds)) /
          60_000,
      ),
    );
    lines.push(
      `[Turn #${run.ordinal}, ${ageMin}m前] User: ${clip(userMsg, 140)} | Tools: ${tools.length}(fail:${failedTools}) | Assistant: ${clip(assistantMsg, 180)}`,
    );
  }

  const recentRuns = epochRuns.slice(recentStartIdx);
  for (let i = 0; i < recentRuns.length; i += 1) {
    const run = recentRuns[i]!;
    const isLast = i === recentRuns.length - 1;
    const msgs = messagesByRun.get(run.id) ?? [];
    const userMsg = msgs.find((m) => m.role === "user")?.text ?? "";
    const assistantMsg =
      msgs.findLast((m) => m.role === "assistant" && !m.notification)?.text ?? "";
    const items = itemsByRun.get(run.id) ?? [];
    const cmdItems = items.filter((item) => item.type === "command_execution");
    const cmdFailed = cmdItems.filter((item) => item.status === "failed").length;
    const fileChanges = items.filter((item) => item.type === "file_change").length;
    const ageMin = Math.max(
      0,
      Math.round(
        (input.nowMs - (run.completedAt?.epochMilliseconds ?? run.requestedAt.epochMilliseconds)) /
          60_000,
      ),
    );
    lines.push(
      `[Recent Turn #${run.ordinal}${isLast ? " (LATEST)" : ""}, ${ageMin}m前, status=${run.status}, cmds=${cmdItems.length}(fail:${cmdFailed}), edits=${fileChanges}]`,
    );
    lines.push(`User: ${clip(userMsg, isLast ? 1000 : 600)}`);
    lines.push(`Assistant: ${clip(assistantMsg, isLast ? 1800 : 800)}`);
  }

  return lines.join("\n");
}

export async function evaluateCompactionContext(input: {
  readonly stateDir: string | undefined;
  readonly digest: string;
  readonly signal?: AbortSignal;
}): Promise<CompactionEvaluationResult | null> {
  const { text, model } = await completeAuxText(input.stateDir, {
    profile: "decision",
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: input.digest }],
    maxTokens: 1024,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const parsed = extractJsonObject(text);
  if (!parsed) return null;

  const decisionRaw = parsed.decision;
  const decision =
    decisionRaw === "auto_compact" ||
    decisionRaw === "suggest_compact" ||
    decisionRaw === "suggest_new_thread" ||
    decisionRaw === "wait"
      ? decisionRaw
      : "wait";
  const confidenceRaw = Number(parsed.confidence);
  const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0;
  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim().length > 0
      ? parsed.reason.trim().slice(0, 200)
      : "上下文已接近阈值";

  return {
    stageCompleted: Boolean(parsed.stageCompleted),
    imagesObsolete: Boolean(parsed.imagesObsolete),
    decision,
    confidence,
    reason,
    model,
  };
}
