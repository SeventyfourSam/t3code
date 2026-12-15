/**
 * Effect background worker pushing Bark notifications on run completion/failure and pending approval/user-input requests.
 * Started by `serverCustom.ts`; `parseBarkTarget` and `sendBarkNotification` are also reused by `TrafficMonitorService.ts`.
 * Reads `<stateDir>/context-policy.json` (`notifications.bark`) dynamically and optionally summarizes events via `AuxModelRouter.ts`.
 */
import * as C from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { completeAuxText } from "../auxModel/AuxModelRouter.ts";
import {
  type BarkNotificationPolicy,
  type ContextPolicyConfig,
  readContextPolicySync,
} from "../auxModel/ContextPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";

type BarkEventKind = "completed" | "approval" | "userInput" | "failed";
type BarkTarget = { readonly endpoint: string; readonly deviceKey: string };
type BarkPushPayload = {
  readonly title: string;
  readonly body: string;
  readonly group: string;
  readonly level: "active" | "timeSensitive";
};
export interface BarkSummaryContext {
  readonly kind: BarkEventKind;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly isSubagent: boolean;
  readonly userText?: string;
  readonly assistantText?: string;
  readonly errorText?: string;
  readonly requestText?: string;
  readonly changedFileCount?: number;
  readonly maxChars: number;
}
type BarkSummarizeFn = (
  i: BarkSummaryContext,
  policy: BarkNotificationPolicy,
  stateDir: string | undefined,
) => Promise<string>;
type ThreadRecords = Pick<
  C.OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "runtimeRequests" | "turnItems"
>;

const KIND_INFO: Record<BarkEventKind, readonly [tag: string, fallback: string]> = {
  completed: ["完成", "本轮任务已完成"],
  approval: ["审批", "需要确认操作权限"],
  userInput: ["提问", "等待你回答问题"],
  failed: ["失败", "任务执行失败"],
};
const SUMMARY_SYSTEM_PROMPT = `你是精炼的手机通知助手。请把编码 Agent 的当前状态压缩成一句完整的简体中文通知正文。
严格要求：
1. 只输出一句话，不要引号、不要序号、不要 Markdown、不要前缀（如“摘要：”“状态：”），也不要重复项目名（标题里已有）。
2. 语句必须完整，尽量控制在目标字数内，绝不超过上限，直接说清核心结果、需要审批的操作、提问重点或失败原因。
3. 信息不足时给出最自然简洁的状态描述。`;

// Converts `https://<host>/<deviceKey>` into a `POST /push` target so notification text travels in JSON rather than URL paths.
export function parseBarkTarget(rawUrl: string): BarkTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const u = URL.parse(trimmed);
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password)
    return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const key = parts.pop();
  if (!key) return null;
  u.pathname = `/${[...parts, "push"].join("/")}`;
  u.search = u.hash = "";
  return { endpoint: u.toString(), deviceKey: decodeURIComponent(key) };
}

const collapseWs = (s: string) => s.replace(/\s+/gu, " ").trim();
const clipChars = (s: string, max: number) => {
  const chars = Array.from(s);
  return chars.length <= max
    ? s
    : max <= 1
      ? chars.slice(0, max).join("")
      : `${chars.slice(0, max - 1).join("")}…`;
};

export function normalizeBarkSummary(raw: string, maxChars: number): string {
  const first =
    raw
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const cleaned = collapseWs(
    first
      .replace(/^(?:摘要|总结|状态|通知|结果|回复)[:：]\s*/u, "")
      .replace(/^[`"'“”‘’*#\-\s]+/u, "")
      .replace(/[`"'“”‘’*]+$/u, "")
      .replace(/[。！!；;]+$/u, ""),
  );
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join("");
}

export function buildBarkNotificationTitle(i: {
  readonly kind: BarkEventKind;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly isSubagent: boolean;
}): string {
  const [proj, thread] = [collapseWs(i.projectTitle), collapseWs(i.threadTitle)];
  const label = proj && thread && thread !== proj ? `${proj} · ${thread}` : proj || thread || "T3";
  return clipChars(`[${KIND_INFO[i.kind][0]}${i.isSubagent ? "·子任务" : ""}] ${label}`, 48);
}

export function buildBarkFallbackSummary(i: BarkSummaryContext): string {
  const raw =
    i.kind === "failed"
      ? i.errorText
      : i.kind === "approval" || i.kind === "userInput"
        ? i.requestText
        : i.assistantText || i.userText;
  return (raw ? normalizeBarkSummary(raw, i.maxChars) : "") || KIND_INFO[i.kind][1];
}

const buildAuxUserPrompt = (i: BarkSummaryContext) =>
  [
    `事件类型: ${KIND_INFO[i.kind][0]}`,
    `字数要求: 建议${Math.max(8, i.maxChars - 4)}字以内，硬上限${i.maxChars}字`,
    `项目: ${i.projectTitle || "未知"}`,
    `会话: ${i.threadTitle || "未命名"}`,
    ...(
      [
        ["用户请求", i.userText, 180],
        ["待处理请求", i.requestText, 380],
        ["报错信息", i.errorText, 380],
        ["助手回复", i.assistantText, 520],
      ] as const
    )
      .filter(([, text]) => Boolean(text))
      .map(([label, text, max]) => `${label}: ${clipChars(collapseWs(text!), max)}`),
    ...(i.changedFileCount ? [`修改文件数: ${i.changedFileCount}`] : []),
    `请输出一句完整且不超过${i.maxChars}字的简体中文状态摘要（不要包含项目名）：`,
  ].join("\n");

// Suppress Bark alerts for internal rollover, `/compact`, and server-initiated idle-compaction maintenance runs.
function isHousekeepingRun(
  run: C.OrchestrationV2Run,
  messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>,
) {
  if (run.rolloverKind !== undefined) return true;
  const u = messages.find((m) => m.id === run.userMessageId);
  const t = u?.text.trim() ?? "";
  return (
    Boolean(u) &&
    (/^\/compact(?:\s|$)/iu.test(t) ||
      (u!.creationSource === "server" && t === C.IDLE_COMPACTION_TEXT))
  );
}

function extractRequestText(
  req: C.OrchestrationV2RuntimeRequest,
  items: ReadonlyArray<C.OrchestrationV2TurnItem>,
) {
  const item = items.find(
    (e) =>
      (e.type === "approval_request" || e.type === "user_input_request") && e.requestId === req.id,
  );
  if (item?.type === "approval_request") {
    const parts = [
      item.appName ? `应用 ${item.appName}` : "",
      item.prompt ?? "",
      item.reason ?? "",
      item.title ?? "",
    ]
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length) return parts.join(": ");
  }
  if (item?.type === "user_input_request") {
    const qs = item.questions
      .map(
        (q) =>
          `${q.header ? `${q.header}: ` : ""}${q.question}${q.options?.length ? `（选项：${q.options.map((o) => o.label).join(" / ")}）` : ""}`,
      )
      .filter(Boolean);
    if (qs.length) return qs.join("；");
  }
  return req.kind === "user_input" ? "等待用户回答问题" : `请求 ${req.kind} 权限`;
}

function extractRunContext(run: C.OrchestrationV2Run, rec: ThreadRecords) {
  const userText = rec.messages.find((m) => m.id === run.userMessageId)?.text;
  const assistantText = rec.messages
    .filter((m) => m.runId === run.id && m.role === "assistant")
    .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds)
    .at(-1)?.text;
  const runItems = rec.turnItems.filter((it) => it.runId === run.id);
  const errItem = runItems.findLast((it) => it.type === "error");
  const changed = new Set(
    runItems.flatMap((it) => (it.type === "file_change" && it.fileName ? [it.fileName] : [])),
  );
  return {
    ...(userText !== undefined ? { userText } : {}),
    ...(assistantText !== undefined ? { assistantText } : {}),
    ...(errItem?.type === "error" ? { errorText: errItem.failure.message } : {}),
    ...(changed.size ? { changedFileCount: changed.size } : {}),
  };
}

export async function sendBarkNotification(opts: {
  readonly target: BarkTarget;
  readonly payload: BarkPushPayload;
  readonly fetchImpl?: typeof fetch;
}): Promise<void> {
  const res = await (opts.fetchImpl ?? fetch)(opts.target.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
    body: JSON.stringify({ device_key: opts.target.deviceKey, ...opts.payload }),
  });
  if (!res.ok) throw new Error(`Bark HTTP ${res.status}`);
  const body = (await res.json()) as { readonly code?: unknown };
  if (body.code !== 200)
    throw new Error(`Bark rejected notification (code=${String(body.code ?? "unknown")})`);
}

async function defaultSummarize(
  input: BarkSummaryContext,
  policy: BarkNotificationPolicy,
  stateDir: string | undefined,
) {
  if (!policy.useAuxSummary) return buildBarkFallbackSummary(input);
  try {
    const res = await completeAuxText(stateDir, {
      profile: "decision",
      system: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildAuxUserPrompt(input) }],
      maxTokens: 128,
      policyOverride: {
        perRequestTimeoutMs: Math.max(2_000, Math.floor(policy.summaryTimeoutMs / 2)),
        totalTimeoutMs: policy.summaryTimeoutMs,
      },
    });
    const norm = normalizeBarkSummary(res.text, input.maxChars);
    if (norm) return norm;
  } catch {}
  return buildBarkFallbackSummary(input);
}

export const make = Effect.fn("BarkNotificationService.make")(function* (options?: {
  readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig;
  readonly summarize?: BarkSummarizeFn;
  readonly fetchImpl?: typeof fetch;
  readonly settleDelayMs?: number;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const readPolicy = options?.readPolicy ?? readContextPolicySync;
  const summarize: BarkSummarizeFn = options?.summarize ?? defaultSummarize;
  const settleDelayMs = options?.settleDelayMs ?? 300;
  const notifiedKeys = new Set<string>();

  const deliver = Effect.fn("BarkNotificationService.deliver")(
    function* (
      key: string,
      kind: BarkEventKind,
      threadId: C.ThreadId,
      runId?: C.RunId,
      requestId?: C.RuntimeRequestId,
    ) {
      if (notifiedKeys.has(key)) return;
      // Delay briefly so quickly resolved requests get cancelled via `FiberMap.remove` before summarizing or pushing.
      if (settleDelayMs > 0) yield* Effect.sleep(Duration.millis(settleDelayMs));
      if (notifiedKeys.has(key)) return;
      const policy = readPolicy(stateDir).notifications.bark;
      const target = policy.enabled && policy.events[kind] ? parseBarkTarget(policy.url) : null;
      if (!target) return;

      const rec = yield* projections.getThreadRecords(
        threadId,
        ["runs", "messages", "runtimeRequests", "turnItems"],
        {},
      );
      const { thread } = rec;
      if (thread.deletedAt !== null || thread.archivedAt !== null) return;
      // Subagents still notify for interactive approval/user-input prompts, but suppress noisy completed/failed run alerts.
      const isSubagent = !C.isListedThreadLineage(thread.lineage);
      if ((kind === "completed" || kind === "failed") && isSubagent) return;

      let fields: Partial<BarkSummaryContext> | null = null;
      if (kind === "completed" || kind === "failed") {
        const run = rec.runs.find((c) => c.id === runId);
        if (run && run.status === kind && !isHousekeepingRun(run, rec.messages))
          fields = extractRunContext(run, rec);
      } else {
        const req = rec.runtimeRequests.find((c) => c.id === requestId);
        if (req?.status === "pending") {
          const latestRun = rec.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
          const userText = latestRun
            ? rec.messages.find((m) => m.id === latestRun.userMessageId)?.text
            : undefined;
          fields = {
            requestText: extractRequestText(req, rec.turnItems),
            ...(userText !== undefined ? { userText } : {}),
          };
        }
      }
      if (!fields) return;

      const project = yield* projects
        .getById(thread.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const projectTitle = Option.isSome(project) ? project.value.title : "";
      const threadTitle = thread.title ?? "";
      const body = yield* Effect.promise(() =>
        summarize(
          {
            kind,
            projectTitle,
            threadTitle,
            isSubagent,
            ...fields,
            maxChars: policy.summaryMaxChars,
          },
          policy,
          stateDir,
        ),
      );
      const title = buildBarkNotificationTitle({ kind, projectTitle, threadTitle, isSubagent });
      // Mark delivered before HTTP POST so concurrent triggers cannot double-push.
      notifiedKeys.add(key);
      if (notifiedKeys.size > 2_000) notifiedKeys.delete(notifiedKeys.values().next().value!);

      yield* Effect.tryPromise({
        try: () =>
          sendBarkNotification({
            target,
            payload: {
              title,
              body,
              group: policy.group,
              level: kind === "completed" ? "active" : "timeSensitive",
            },
            ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          }),
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      }).pipe(
        Effect.catch((reason) =>
          Effect.logWarning("bark notification failed", { threadId, kind, reason }),
        ),
      );
    },
    (eff, _k, kind, threadId, _r, _req) =>
      eff.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bark notification skipped", { threadId, kind, cause }),
        ),
      ),
  );

  const start = Effect.fn("BarkNotificationService.start")(function* () {
    const pending = yield* FiberMap.make<string>();
    const schedule = (
      key: string,
      kind: BarkEventKind,
      threadId: C.ThreadId,
      runId?: C.RunId,
      reqId?: C.RuntimeRequestId,
    ) =>
      notifiedKeys.has(key)
        ? Effect.void
        : FiberMap.run(pending, key, deliver(key, kind, threadId, runId, reqId));
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (ev: C.OrchestrationV2DomainEvent) => {
        if (
          ev.type === "run.updated" &&
          (ev.payload.status === "completed" || ev.payload.status === "failed")
        )
          return schedule(
            `run:${ev.payload.status}:${ev.payload.id}`,
            ev.payload.status,
            ev.threadId,
            ev.payload.id,
          );
        if (ev.type === "runtime-request.updated" && ev.payload.kind !== "dynamic_tool_call") {
          const key = `request:${ev.payload.id}`;
          return ev.payload.status !== "pending"
            ? FiberMap.remove(pending, key)
            : schedule(
                key,
                ev.payload.kind === "user_input" ? "userInput" : "approval",
                ev.threadId,
                undefined,
                ev.payload.id,
              );
        }
        return Effect.void;
      }),
    );
  });

  return { start };
});
