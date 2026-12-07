// @effect-diagnostics globalFetch:off -- Direct Bark HTTP push uses AbortSignal timeout and redirect: "error".
import {
  IDLE_COMPACTION_TEXT,
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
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

export type BarkEventKind = "completed" | "approval" | "userInput" | "failed";

export interface BarkTarget {
  readonly endpoint: string;
  readonly deviceKey: string;
}

export interface BarkPushPayload {
  readonly title: string;
  readonly body: string;
  readonly group: string;
  readonly level: "active" | "timeSensitive";
}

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

type NotificationThreadRecords = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "runtimeRequests" | "turnItems"
>;

const MAX_NOTIFIED_KEYS = 2_000;
const DEFAULT_SETTLE_DELAY_MS = 300;
const BARK_REQUEST_TIMEOUT_MS = 8_000;

const KIND_TAG: Readonly<Record<BarkEventKind, string>> = {
  completed: "完成",
  approval: "审批",
  userInput: "提问",
  failed: "失败",
};

const KIND_DEFAULT_FALLBACK: Readonly<Record<BarkEventKind, string>> = {
  completed: "本轮任务已完成",
  approval: "需要确认操作权限",
  userInput: "等待你回答问题",
  failed: "任务执行失败",
};

const SUMMARY_SYSTEM_PROMPT = `你是精炼的手机通知助手。请把编码 Agent 的当前状态压缩成一句完整的简体中文通知正文。
严格要求：
1. 只输出一句话，不要引号、不要序号、不要 Markdown、不要前缀（如“摘要：”“状态：”），也不要重复项目名（标题里已有）。
2. 语句必须完整，尽量控制在目标字数内，绝不超过上限，直接说清核心结果、需要审批的操作、提问重点或失败原因。
3. 信息不足时给出最自然简洁的状态描述。`;

export function parseBarkTarget(rawUrl: string): BarkTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    return null;
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  const deviceKey = parts.pop();
  if (!deviceKey) return null;
  parsed.pathname = `/${[...parts, "push"].join("/")}`;
  parsed.search = "";
  parsed.hash = "";
  return {
    endpoint: parsed.toString(),
    deviceKey: decodeURIComponent(deviceKey),
  };
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

export function normalizeBarkSummary(raw: string, maxChars: number): string {
  const firstLine =
    raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const cleaned = collapseWhitespace(
    firstLine
      .replace(/^(?:摘要|总结|状态|通知|结果|回复)[:：]\s*/u, "")
      .replace(/^[`"'“”‘’*#\-\s]+/u, "")
      .replace(/[`"'“”‘’*]+$/u, "")
      .replace(/[。！!；;]+$/u, ""),
  );
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join("");
}

export function buildBarkNotificationTitle(input: {
  readonly kind: BarkEventKind;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly isSubagent: boolean;
}): string {
  const prefix = `[${KIND_TAG[input.kind]}${input.isSubagent ? "·子任务" : ""}]`;
  const project = collapseWhitespace(input.projectTitle);
  const thread = collapseWhitespace(input.threadTitle);
  const label =
    project && thread && thread !== project ? `${project} · ${thread}` : project || thread || "T3";
  return clipChars(`${prefix} ${label}`, 48);
}

export function buildBarkFallbackSummary(input: BarkSummaryContext): string {
  const rawCandidate =
    input.kind === "failed"
      ? input.errorText
      : input.kind === "approval" || input.kind === "userInput"
        ? input.requestText
        : input.assistantText || input.userText;
  if (rawCandidate) {
    const normalized = normalizeBarkSummary(rawCandidate, input.maxChars);
    if (normalized) return normalized;
  }
  return KIND_DEFAULT_FALLBACK[input.kind];
}

function buildAuxUserPrompt(input: BarkSummaryContext): string {
  const targetChars = Math.max(8, input.maxChars - 4);
  const lines = [
    `事件类型: ${KIND_TAG[input.kind]}`,
    `字数要求: 建议${targetChars}字以内，硬上限${input.maxChars}字`,
    `项目: ${input.projectTitle || "未知"}`,
    `会话: ${input.threadTitle || "未命名"}`,
  ];
  if (input.userText) lines.push(`用户请求: ${clipChars(collapseWhitespace(input.userText), 180)}`);
  if (input.requestText) {
    lines.push(`待处理请求: ${clipChars(collapseWhitespace(input.requestText), 380)}`);
  }
  if (input.errorText) {
    lines.push(`报错信息: ${clipChars(collapseWhitespace(input.errorText), 380)}`);
  }
  if (input.assistantText) {
    lines.push(`助手回复: ${clipChars(collapseWhitespace(input.assistantText), 520)}`);
  }
  if (input.changedFileCount && input.changedFileCount > 0) {
    lines.push(`修改文件数: ${input.changedFileCount}`);
  }
  lines.push(`请输出一句完整且不超过${input.maxChars}字的简体中文状态摘要（不要包含项目名）：`);
  return lines.join("\n");
}

function isInternalHousekeepingRun(
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): boolean {
  if (run.rolloverKind !== undefined) return true;
  const userMsg = messages.find((message) => message.id === run.userMessageId);
  if (!userMsg) return false;
  const trimmed = userMsg.text.trim();
  if (/^\/compact(?:\s|$)/iu.test(trimmed)) return true;
  if (userMsg.creationSource === "server" && trimmed === IDLE_COMPACTION_TEXT) return true;
  return false;
}

function extractRequestText(
  request: OrchestrationV2RuntimeRequest,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): string {
  const item = turnItems.find(
    (entry) =>
      (entry.type === "approval_request" || entry.type === "user_input_request") &&
      entry.requestId === request.id,
  );
  if (item?.type === "approval_request") {
    const parts = [
      item.appName ? `应用 ${item.appName}` : "",
      item.prompt ?? "",
      item.reason ?? "",
      item.title ?? "",
    ]
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts.join(": ");
  }
  if (item?.type === "user_input_request") {
    const questions = item.questions
      .map((q) => {
        const opts =
          q.options && q.options.length > 0
            ? `（选项：${q.options.map((option) => option.label).join(" / ")}）`
            : "";
        return `${q.header ? `${q.header}: ` : ""}${q.question}${opts}`;
      })
      .filter(Boolean);
    if (questions.length > 0) return questions.join("；");
  }
  return request.kind === "user_input" ? "等待用户回答问题" : `请求 ${request.kind} 权限`;
}

function extractRunContext(
  run: OrchestrationV2Run,
  records: NotificationThreadRecords,
): {
  readonly userText: string | undefined;
  readonly assistantText: string | undefined;
  readonly errorText: string | undefined;
  readonly changedFileCount: number;
} {
  const userMessage = records.messages.find((message) => message.id === run.userMessageId);
  const assistantMessages = records.messages
    .filter((message) => message.runId === run.id && message.role === "assistant")
    .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds);
  const latestAssistant = assistantMessages[assistantMessages.length - 1];

  const runItems = records.turnItems.filter((item) => item.runId === run.id);
  const errorItem = [...runItems].reverse().find((item) => item.type === "error");
  const changedFiles = new Set(
    runItems
      .filter((item) => item.type === "file_change")
      .map((item) => (item.type === "file_change" ? item.fileName : "")),
  );
  changedFiles.delete("");

  return {
    userText: userMessage?.text,
    assistantText: latestAssistant?.text,
    errorText: errorItem?.type === "error" ? errorItem.failure.message : undefined,
    changedFileCount: changedFiles.size,
  };
}

export async function sendBarkNotification(options: {
  readonly target: BarkTarget;
  readonly payload: BarkPushPayload;
  readonly fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(options.target.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(BARK_REQUEST_TIMEOUT_MS),
    redirect: "error",
    body: JSON.stringify({
      device_key: options.target.deviceKey,
      title: options.payload.title,
      body: options.payload.body,
      group: options.payload.group,
      level: options.payload.level,
    }),
  });
  if (!response.ok) {
    throw new Error(`Bark HTTP ${response.status}`);
  }
  const body = (await response.json()) as { readonly code?: unknown };
  if (body.code !== 200) {
    throw new Error(`Bark rejected notification (code=${String(body.code ?? "unknown")})`);
  }
}

export type BarkSummarizeFn = (
  input: BarkSummaryContext,
  policy: BarkNotificationPolicy,
  stateDir: string | undefined,
) => Promise<string>;

async function defaultSummarizeWithAux(
  input: BarkSummaryContext,
  policy: BarkNotificationPolicy,
  stateDir: string | undefined,
): Promise<string> {
  if (!policy.useAuxSummary) {
    return buildBarkFallbackSummary(input);
  }
  try {
    const result = await completeAuxText(stateDir, {
      profile: "decision",
      system: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildAuxUserPrompt(input) }],
      maxTokens: 128,
      policyOverride: {
        perRequestTimeoutMs: Math.max(2_000, Math.floor(policy.summaryTimeoutMs / 2)),
        totalTimeoutMs: policy.summaryTimeoutMs,
      },
    });
    const normalized = normalizeBarkSummary(result.text, input.maxChars);
    if (normalized) return normalized;
  } catch {
    // Fall through to deterministic summary so Bark push still arrives even when 58597 is down.
  }
  return buildBarkFallbackSummary(input);
}

function isEventEnabled(policy: BarkNotificationPolicy, kind: BarkEventKind): boolean {
  switch (kind) {
    case "completed":
      return policy.events.completed;
    case "approval":
      return policy.events.approval;
    case "userInput":
      return policy.events.userInput;
    case "failed":
      return policy.events.failed;
  }
}

/**
 * Sends local Bark push notifications with concise 58597 Chinese summaries across all providers
 * when a run completes/fails or requests user approval/input.
 */
export const make = Effect.fn("BarkNotificationService.make")(function* (options?: {
  readonly readPolicy?: (stateDir: string | undefined) => ContextPolicyConfig;
  readonly summarize?: BarkSummarizeFn;
  readonly fetchImpl?: typeof fetch;
  readonly settleDelayMs?: number;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const config = yield* ServerConfig.ServerConfig;

  const readPolicy = options?.readPolicy ?? readContextPolicySync;
  const summarize: BarkSummarizeFn = options?.summarize ?? defaultSummarizeWithAux;
  const settleDelayMs = options?.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
  const notifiedKeys = new Set<string>();

  const recordNotified = (key: string) => {
    notifiedKeys.add(key);
    while (notifiedKeys.size > MAX_NOTIFIED_KEYS) {
      const oldest = notifiedKeys.values().next().value;
      if (oldest === undefined) break;
      notifiedKeys.delete(oldest);
    }
  };

  const loadRecords = (threadId: ThreadId) =>
    projections.getThreadRecords(
      threadId,
      ["runs", "messages", "runtimeRequests", "turnItems"],
      {},
    );

  const deliver = Effect.fn("BarkNotificationService.deliver")(
    function* (input: {
      readonly key: string;
      readonly kind: BarkEventKind;
      readonly threadId: ThreadId;
      readonly runId?: RunId;
      readonly requestId?: RuntimeRequestId;
    }) {
      if (notifiedKeys.has(input.key)) return;
      if (settleDelayMs > 0) {
        yield* Effect.sleep(Duration.millis(settleDelayMs));
      }
      if (notifiedKeys.has(input.key)) return;

      const barkPolicy = readPolicy(config.stateDir).notifications.bark;
      if (!barkPolicy.enabled || !isEventEnabled(barkPolicy, input.kind)) return;
      const target = parseBarkTarget(barkPolicy.url);
      if (!target) return;

      const records = yield* loadRecords(input.threadId);
      const { thread } = records;
      if (thread.deletedAt !== null || thread.archivedAt !== null) return;

      const isSubagent = !isListedThreadLineage(thread.lineage);
      if ((input.kind === "completed" || input.kind === "failed") && isSubagent) {
        return;
      }

      let userText: string | undefined;
      let assistantText: string | undefined;
      let errorText: string | undefined;
      let requestText: string | undefined;
      let changedFileCount = 0;

      if (input.kind === "completed" || input.kind === "failed") {
        const run = records.runs.find((candidate) => candidate.id === input.runId);
        if (!run || run.status !== input.kind) return;
        if (isInternalHousekeepingRun(run, records.messages)) return;
        const extracted = extractRunContext(run, records);
        userText = extracted.userText;
        assistantText = extracted.assistantText;
        errorText = extracted.errorText;
        changedFileCount = extracted.changedFileCount;
      } else {
        const request = records.runtimeRequests.find(
          (candidate) => candidate.id === input.requestId,
        );
        if (!request || request.status !== "pending") return;
        requestText = extractRequestText(request, records.turnItems);
        const latestRun = records.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
        if (latestRun) {
          userText = records.messages.find((m) => m.id === latestRun.userMessageId)?.text;
        }
      }

      const project = yield* projects
        .getById(thread.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const projectTitle = Option.isSome(project) ? project.value.title : "";
      const threadTitle = thread.title ?? "";

      const summaryContext: BarkSummaryContext = {
        kind: input.kind,
        projectTitle,
        threadTitle,
        isSubagent,
        ...(userText === undefined ? {} : { userText }),
        ...(assistantText === undefined ? {} : { assistantText }),
        ...(errorText === undefined ? {} : { errorText }),
        ...(requestText === undefined ? {} : { requestText }),
        ...(changedFileCount > 0 ? { changedFileCount } : {}),
        maxChars: barkPolicy.summaryMaxChars,
      };

      const body = yield* Effect.promise(() =>
        summarize(summaryContext, barkPolicy, config.stateDir),
      );
      const title = buildBarkNotificationTitle({
        kind: input.kind,
        projectTitle,
        threadTitle,
        isSubagent,
      });

      // Mark delivered before HTTP POST so concurrent/duplicate triggers cannot double-push.
      recordNotified(input.key);

      yield* Effect.tryPromise({
        try: () =>
          sendBarkNotification({
            target,
            payload: {
              title,
              body,
              group: barkPolicy.group,
              level: input.kind === "completed" ? "active" : "timeSensitive",
            },
            ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          }),
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      }).pipe(
        Effect.catch((reason) =>
          Effect.logWarning("bark notification failed", {
            threadId: input.threadId,
            kind: input.kind,
            reason,
          }),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bark notification skipped", {
            threadId: input.threadId,
            kind: input.kind,
            cause,
          }),
        ),
      ),
  );

  const handleDomainEvent = (
    pending: FiberMap.FiberMap<string>,
    event: OrchestrationV2DomainEvent,
  ): Effect.Effect<void> => {
    if (event.type === "run.updated") {
      if (event.payload.status === "completed") {
        const key = `run:completed:${event.payload.id}`;
        if (notifiedKeys.has(key)) return Effect.void;
        return FiberMap.run(
          pending,
          key,
          deliver({
            key,
            kind: "completed",
            threadId: event.threadId,
            runId: event.payload.id,
          }),
        );
      }
      if (event.payload.status === "failed") {
        const key = `run:failed:${event.payload.id}`;
        if (notifiedKeys.has(key)) return Effect.void;
        return FiberMap.run(
          pending,
          key,
          deliver({
            key,
            kind: "failed",
            threadId: event.threadId,
            runId: event.payload.id,
          }),
        );
      }
      return Effect.void;
    }

    if (event.type === "runtime-request.updated") {
      if (event.payload.kind === "dynamic_tool_call") return Effect.void;
      const key = `request:${event.payload.id}`;
      if (event.payload.status !== "pending") {
        return FiberMap.remove(pending, key);
      }
      if (notifiedKeys.has(key)) return Effect.void;
      const kind: BarkEventKind = event.payload.kind === "user_input" ? "userInput" : "approval";
      return FiberMap.run(
        pending,
        key,
        deliver({
          key,
          kind,
          threadId: event.threadId,
          requestId: event.payload.id,
        }),
      );
    }

    return Effect.void;
  };

  const start = Effect.fn("BarkNotificationService.start")(function* () {
    const pending = yield* FiberMap.make<string>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        handleDomainEvent(pending, event),
      ),
    );
  });

  return { start };
});
