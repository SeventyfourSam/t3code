// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local mock HTTP translation server for tests.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  approvalFeedbackTranslationId,
  CommandId,
  MessageId,
  NodeId,
  parseThreadTranslationPayload,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  runtimeRequestAnswerTranslationId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadRetentionService from "../orchestration-v2/ThreadRetentionService.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Translation from "./ThreadTranslation.ts";

const mockThreadManagement = (partial: Partial<ThreadManagementService["Service"]>) =>
  Layer.succeed(ThreadManagementService, partial as unknown as ThreadManagementService["Service"]);

const services = Translation.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-translation-" })),
  Layer.provide(
    ServerSettings.layerTest({
      providerInstances: {
        [ProviderInstanceId.make("work-claude")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: {},
        },
        [ProviderInstanceId.make("work-agy")]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          config: {},
        },
      },
    }),
  ),
  Layer.provide(Layer.succeed(DocumentText, {} as DocumentText["Service"])),
  Layer.provide(Layer.succeed(ThreadLaunchService, {} as ThreadLaunchService["Service"])),
  Layer.provide(
    mockThreadManagement({
      streamDomainEvents: Stream.empty,
      getThreadShell: () => Effect.succeed(null),
      getThreadSnapshotWindow: (threadId) =>
        Effect.fail(new OrchestratorProjectionError({ threadId })),
    }),
  ),
  Layer.provide(NodeServices.layer),
);

function manualSend(instance: string) {
  return {
    type: "message.dispatch",
    threadId: ThreadId.make(instance),
    commandId: CommandId.make(instance),
    messageId: MessageId.make(instance),
    text: "保留原文",
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
    attachments: [],
    manualComposer: true,
    modelSelection: { instanceId: ProviderInstanceId.make(instance), model: "claude-sonnet-4-5" },
  } as const;
}

it.effect(
  "blocks Claude Code and custom Claude instances without an endpoint until the user cancels",
  () =>
    Effect.gen(function* () {
      const translation = yield* Translation.ThreadTranslation;
      for (const instance of ["claudeAgent", "work-claude"]) {
        const { manualComposer: _flag, ...legacy } = manualSend(instance);
        const command = {
          ...legacy,
          creationSource: "mobile",
          text: instance === "work-claude" ? "Already English" : legacy.text,
        } as const;
        const { threadId, messageId } = command;
        const send = yield* translation.dispatch(command, false).pipe(Effect.forkChild);
        const pending = yield* translation
          .observe({ threadId, messageIds: [], itemIds: [] }, true)
          .pipe(
            Stream.filter((frame) =>
              frame.entries.some(
                (entry) =>
                  entry.id === messageId &&
                  entry.status === "retrying" &&
                  entry.delivery === "pending",
              ),
            ),
            Stream.runHead,
          );
        expect(Option.isSome(pending)).toBe(true);
        const retry = yield* translation.dispatch(command, false).pipe(Effect.forkChild);
        yield* translation.control({ threadId, action: { type: "cancel", messageId } });
        const error = yield* Fiber.join(send).pipe(Effect.flip);
        expect(error.message).toBe("Message cancelled.");
        expect((yield* Fiber.join(retry).pipe(Effect.flip)).message).toBe("Message cancelled.");
        expect((yield* translation.dispatch(command, false).pipe(Effect.flip)).message).toBe(
          "Message cancelled.",
        );
      }
    }).pipe(Effect.provide(services)),
);

it.effect(
  "leaves Chinese launches, sends and queued edits to their original non-Claude provider",
  () =>
    Effect.gen(function* () {
      const translation = yield* Translation.ThreadTranslation;
      for (const instance of ["codex", "antigravity", "work-agy"]) {
        const command = manualSend(instance);
        const { threadId, modelSelection, text, messageId, commandId, manualComposer } = command;
        expect(
          yield* translation.launch({
            threadId,
            commandId,
            modelSelection,
            manualComposer,
            projectId: ProjectId.make("workspace"),
            title: "test",
            workspaceStrategy: { type: "root" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            initialMessage: { text, messageId, attachments: [] },
          }),
        ).toBeUndefined();
        expect(yield* translation.dispatch(command, false)).toBeUndefined();
        expect(
          yield* translation.dispatch(
            {
              threadId,
              commandId,
              modelSelection,
              manualComposer,
              type: "queued-run.edit",
              text,
              runId: RunId.make(instance),
            },
            false,
          ),
        ).toBeUndefined();
        const state = yield* translation
          .observe({ threadId, messageIds: [messageId], itemIds: [] }, true)
          .pipe(Stream.runHead);
        expect(Option.getOrThrow(state)).toEqual({ available: false, enabled: false, entries: [] });
      }
    }).pipe(Effect.provide(services)),
);

function startMockTranslationServer(
  handler: (body: { readonly targetLanguage: string; readonly source: string }) => {
    readonly status?: number;
    readonly text?: string;
  },
) {
  return Effect.acquireRelease(
    Effect.callback<{ readonly url: string; readonly server: NodeHttp.Server }>((resume) => {
      const server = NodeHttp.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ content: string | Array<{ type: string; text?: string }> }>;
          };
          const rawContent = parsed.messages[0]!.content;
          const contentText =
            typeof rawContent === "string" ? rawContent : (rawContent[0]?.text ?? "");
          const data = JSON.parse(contentText) as {
            targetLanguage: string;
            source: string;
          };
          const reply = handler(data);
          if (reply.status && reply.status !== 200) {
            res.writeHead(reply.status, { "retry-after": "60" });
            res.end("rate limited");
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          const payload = JSON.stringify({ text: reply.text ?? data.source });
          const events = [
            { type: "content_block_delta", delta: { type: "text_delta", text: payload } },
            { type: "message_delta", delta: { stop_reason: "end_turn" } },
            { type: "message_stop" },
          ];
          for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
          res.end();
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected TCP address");
        resume(Effect.succeed({ url: `http://127.0.0.1:${address.port}/v1/messages`, server }));
      });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );
}

function makeClaudeShell(threadId: ThreadId, instanceId = "claudeAgent") {
  return {
    id: threadId,
    modelSelection: {
      instanceId: ProviderInstanceId.make(instanceId),
      model: "claude-sonnet-4-5",
    },
    lineage: { relationshipToParent: null },
  };
}

it.effect(
  "blocks Claude runtime-request answers and approval feedback without an endpoint until cancelled, while allowing plain approvals and non-Claude responses",
  () =>
    Effect.gen(function* () {
      const claudeThread = ThreadId.make("claude-question-thread");
      const codexThread = ThreadId.make("codex-question-thread");
      const dispatched: OrchestrationV2ServerCommand[] = [];
      const layer = Translation.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-translation-rq-" })),
        Layer.provide(ServerSettings.layerTest({})),
        Layer.provide(Layer.succeed(DocumentText, {} as DocumentText["Service"])),
        Layer.provide(Layer.succeed(ThreadLaunchService, {} as ThreadLaunchService["Service"])),
        Layer.provide(
          mockThreadManagement({
            streamDomainEvents: Stream.empty,
            getThreadShell: (threadId) =>
              Effect.succeed(
                (threadId === claudeThread
                  ? makeClaudeShell(threadId)
                  : makeClaudeShell(threadId, "codex")) as never,
              ),
            getThreadRecords: (threadId) =>
              Effect.fail(new OrchestratorProjectionError({ threadId })),
            getThreadSnapshotWindow: (threadId) =>
              Effect.fail(new OrchestratorProjectionError({ threadId })),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({
                sequence: 1,
                replayed: false,
                storedEvents: [],
              } as never);
            },
          }),
        ),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const translation = yield* Translation.ThreadTranslation;
        const reqId = RuntimeRequestId.make("req-ask-1");
        const answerEntryId = runtimeRequestAnswerTranslationId(reqId);

        // Plain approval decision without feedback passes straight through.
        expect(
          yield* translation.dispatch(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("cmd-approve"),
              threadId: claudeThread,
              requestId: RuntimeRequestId.make("req-approve-1"),
              decision: "accept",
            },
            false,
          ),
        ).toBeUndefined();

        // Non-Claude answers pass straight through.
        expect(
          yield* translation.dispatch(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("cmd-codex-answer"),
              threadId: codexThread,
              requestId: RuntimeRequestId.make("req-codex-1"),
              answers: { "Which DB?": "使用 SQLite" },
            },
            false,
          ),
        ).toBeUndefined();

        // Claude AskUserQuestion answer blocks and retries until cancelled.
        const answerFiber = yield* translation
          .dispatch(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("cmd-answer-1"),
              threadId: claudeThread,
              requestId: reqId,
              answers: { "Which database?": "使用 SQLite" },
            },
            false,
          )
          .pipe(Effect.forkChild);

        const pendingAnswer = yield* translation
          .observe({ threadId: claudeThread, messageIds: [], itemIds: [] }, true)
          .pipe(
            Stream.filter((frame) =>
              frame.entries.some(
                (entry) =>
                  entry.id === answerEntryId &&
                  entry.status === "retrying" &&
                  entry.delivery === "pending",
              ),
            ),
            Stream.runHead,
          );
        expect(Option.isSome(pendingAnswer)).toBe(true);
        yield* translation.control({
          threadId: claudeThread,
          action: { type: "cancel", messageId: answerEntryId },
        });
        expect((yield* Fiber.join(answerFiber).pipe(Effect.flip)).message).toBe(
          "Message cancelled.",
        );

        // Claude approval decline with feedback also blocks until cancelled.
        const feedbackReqId = RuntimeRequestId.make("req-deny-1");
        const feedbackEntryId = approvalFeedbackTranslationId(feedbackReqId);
        const feedbackFiber = yield* translation
          .dispatch(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("cmd-deny-1"),
              threadId: claudeThread,
              requestId: feedbackReqId,
              decision: "decline",
              feedback: "不要删除这个文件",
            },
            false,
          )
          .pipe(Effect.forkChild);

        const pendingFeedback = yield* translation
          .observe({ threadId: claudeThread, messageIds: [], itemIds: [] }, true)
          .pipe(
            Stream.filter((frame) =>
              frame.entries.some(
                (entry) =>
                  entry.id === feedbackEntryId &&
                  entry.status === "retrying" &&
                  entry.delivery === "pending",
              ),
            ),
            Stream.runHead,
          );
        expect(Option.isSome(pendingFeedback)).toBe(true);
        yield* translation.cancelPending(claudeThread);
        expect((yield* Fiber.join(feedbackFiber).pipe(Effect.flip)).message).toBe(
          "Message cancelled.",
        );
        expect(dispatched).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "translates runtime-request answers, approval feedback, thread.create initialMessage, thread.metadata.update continuation, and read-translates questions & proposed plans",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startMockTranslationServer(({ targetLanguage, source }) => {
          if (targetLanguage === "English") {
            const map: Record<string, string> = {
              "使用 SQLite": "Use SQLite",
              选项一: "Option One",
              补充说明: "Additional notes",
              不要修改配置: "Do not modify config",
              初始消息: "Initial message",
              继续执行: "Continue execution",
            };
            return { text: map[source] ?? `EN:${source}` };
          }
          const readMap: Record<string, string> = {
            Database: "数据库",
            "Which database should we use?": "我们应该使用哪个数据库？",
            "Fast local file": "快速本地文件",
            "⟦T0⟧ Implementation Plan\nAdd translation support.": "⟦T0⟧ 实施计划\n添加翻译支持。",
          };
          return { text: readMap[source] ?? `ZH:${source}` };
        });

        const threadId = ThreadId.make("claude-full-thread");
        const runId = RunId.make("run-claude-1");
        const reqId = RuntimeRequestId.make("req-ask-full");
        const questionItemId = TurnItemId.make("item-ask-1");
        const planItemId = TurnItemId.make("item-plan-1");
        const now = yield* DateTime.now;
        const questionItem = {
          id: questionItemId,
          threadId,
          runId,
          nodeId: NodeId.make("node-1"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting" as const,
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request" as const,
          requestId: reqId,
          questions: [
            {
              id: "Which database should we use?",
              header: "Database",
              question: "Which database should we use?",
              options: [{ label: "SQLite", description: "Fast local file", value: "opt_sqlite" }],
              multiSelect: false,
            },
            {
              id: "Details",
              header: "Details",
              question: "Any details?",
              options: [],
              multiSelect: true,
            },
          ],
        };
        const planItem = {
          id: planItemId,
          threadId,
          runId,
          nodeId: NodeId.make("node-2"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "proposed_plan" as const,
          planId: PlanId.make("plan-1"),
          markdown: "# Implementation Plan\nAdd translation support.",
          streaming: false,
        };
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const layer = Translation.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-translation-e2e-" })),
          Layer.provide(
            ServerSettings.layerTest({
              translation: { endpoint: server.url, model: "mock-translator" },
            }),
          ),
          Layer.provide(Layer.succeed(DocumentText, {} as DocumentText["Service"])),
          Layer.provide(Layer.succeed(ThreadLaunchService, {} as ThreadLaunchService["Service"])),
          Layer.provide(
            mockThreadManagement({
              streamDomainEvents: Stream.empty,
              getThreadShell: (id) => Effect.succeed(makeClaudeShell(id) as never),
              getMessagesById: () => Effect.succeed(new Map()),
              getTurnItem: ({ itemId }) =>
                Effect.succeed({
                  item:
                    itemId === questionItemId
                      ? questionItem
                      : itemId === planItemId
                        ? planItem
                        : null,
                } as never),
              getThreadRecords: (_id, _fields, options) =>
                Effect.succeed({
                  thread: { id: threadId, deletedAt: null },
                  runs: options?.runStatuses?.includes("rolled_back")
                    ? []
                    : [
                        {
                          id: runId,
                          status: "running",
                          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                          modelSelection: makeClaudeShell(threadId).modelSelection,
                        },
                      ],
                  nodes: [],
                  runtimeRequests: [],
                  turnItems: [questionItem, planItem],
                  messages: [],
                } as never),
              getThreadSnapshotWindow: (id) =>
                Effect.fail(new OrchestratorProjectionError({ threadId: id })),
              dispatch: (command) => {
                dispatched.push(command);
                return Effect.succeed({
                  sequence: dispatched.length,
                  replayed: false,
                  storedEvents: [],
                } as never);
              },
            }),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const translation = yield* Translation.ThreadTranslation;

          // 1. Structured runtime-request answers (preserves question IDs, arrays, empty optional, opaque option.value).
          const answerResult = yield* translation.dispatch(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("cmd-answers-ok"),
              threadId,
              requestId: reqId,
              answers: {
                "Which database should we use?": "opt_sqlite",
                Details: ["选项一", "补充说明", ""],
                Custom: { answers: ["使用 SQLite"] },
                Skipped: "",
              },
            },
            false,
          );
          expect(answerResult).toBeDefined();
          expect(dispatched[0]).toMatchObject({
            type: "runtime-request.respond",
            requestId: reqId,
            answers: {
              "Which database should we use?": "opt_sqlite",
              Details: ["Option One", "Additional notes", ""],
              Custom: ["Use SQLite"],
              Skipped: "",
            },
          });

          // 2. Approval decline feedback.
          yield* translation.dispatch(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("cmd-feedback-ok"),
              threadId,
              requestId: RuntimeRequestId.make("req-approval-2"),
              decision: "decline",
              feedback: "不要修改配置",
            },
            false,
          );
          expect(dispatched[1]).toMatchObject({
            type: "runtime-request.respond",
            decision: "decline",
            feedback: "Do not modify config",
          });

          // 3. thread.create with initialMessage.
          yield* translation.dispatch(
            {
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("cmd-create-msg"),
              threadId,
              projectId: ProjectId.make("proj-1"),
              title: "New thread",
              modelSelection: makeClaudeShell(threadId).modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              initialMessage: {
                messageId: MessageId.make("msg-initial"),
                text: "初始消息",
                attachments: [],
              },
            },
            false,
          );
          expect(dispatched[2]).toMatchObject({
            type: "thread.create",
            initialMessage: { text: "Initial message" },
          });

          // 4. thread.metadata.update with continuation.
          yield* translation.dispatch(
            {
              type: "thread.metadata.update",
              commandId: CommandId.make("cmd-meta-cont"),
              threadId,
              continuation: {
                messageId: MessageId.make("msg-cont"),
                text: "继续执行",
              },
            },
            false,
          );
          expect(dispatched[3]).toMatchObject({
            type: "thread.metadata.update",
            continuation: { text: "Continue execution" },
          });

          // 5. Read translation for user_input_request questions and proposed_plan.
          const readState = yield* translation
            .observe(
              {
                threadId,
                messageIds: [runtimeRequestAnswerTranslationId(reqId)],
                itemIds: [questionItemId, planItemId],
              },
              true,
            )
            .pipe(
              Stream.filter((frame) => {
                const q = frame.entries.find((e) => e.id === questionItemId);
                const p = frame.entries.find((e) => e.id === planItemId);
                return q?.status === "ready" && p?.status === "ready";
              }),
              Stream.runHead,
            );
          const readyFrame = Option.getOrThrow(readState);
          const qEntry = readyFrame.entries.find((e) => e.id === questionItemId)!;
          const qPayload = parseThreadTranslationPayload(qEntry.payload);
          expect(qPayload?.kind).toBe("user_input_questions");
          if (qPayload?.kind === "user_input_questions") {
            expect(qPayload.translated?.["Which database should we use?"]?.question).toBe(
              "我们应该使用哪个数据库？",
            );
            expect(
              qPayload.translated?.["Which database should we use?"]?.options[0]?.description,
            ).toBe("快速本地文件");
          }
          const pEntry = readyFrame.entries.find((e) => e.id === planItemId)!;
          expect(pEntry.text).toBe("# 实施计划\n添加翻译支持。");

          // 6. remoteView translates question & plan, preserves option.value, and restores original user answer.
          const remoteFrame = yield* translation.remote.frame(
            threadId,
            {
              kind: "event",
              sequence: 10,
              event: {
                type: "turn-item.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...questionItem,
                  status: "completed",
                  questionAnswer: {
                    requestId: reqId,
                    answers: {
                      "Which database should we use?": "opt_sqlite",
                      Details: ["Option One", "Additional notes", ""],
                      Custom: ["Use SQLite"],
                      Skipped: "",
                    },
                    attachmentsByQuestionId: {},
                    questionTextById: {
                      "Which database should we use?": "Which database should we use?",
                    },
                  },
                },
              },
            } as never,
            true,
          );
          expect(remoteFrame.kind).toBe("event");
          if (remoteFrame.kind === "event" && remoteFrame.event.type === "turn-item.updated") {
            const item = remoteFrame.event.payload;
            expect(item.type).toBe("user_input_request");
            if (item.type === "user_input_request") {
              expect(item.questions[0]?.question).toBe("我们应该使用哪个数据库？");
              expect(item.questions[0]?.options[0]?.value).toBe("opt_sqlite");
              expect(item.questionAnswer?.questionTextById?.["Which database should we use?"]).toBe(
                "我们应该使用哪个数据库？",
              );
              expect(item.questionAnswer?.answers).toEqual({
                "Which database should we use?": "opt_sqlite",
                Details: ["选项一", "补充说明", ""],
                Custom: ["使用 SQLite"],
                Skipped: "",
              });
            }
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.live(
  "drops pruned turn-item translations via retention stream, skips reasoning, and skips internal rollover messages",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-rollover-prune");
        const normalRunId = RunId.make("run-normal");
        const rolloverRunId = RunId.make("run-rollover");
        const answerMessageId = MessageId.make("msg-answer");
        const rolloverMessageId = MessageId.make("msg-rollover-anchor");
        const planItemId = TurnItemId.make("ti-plan-pruned");
        const reasoningItemId = TurnItemId.make("ti-reasoning-skipped");
        const now = DateTime.makeUnsafe("2026-12-05T00:00:00.000Z");
        const prunedPubSub =
          yield* PubSub.unbounded<ThreadRetentionService.ThreadRetentionPrunedItemsEvent>();
        const retentionSubscribed = yield* Deferred.make<void>();

        const answerMessage = {
          id: answerMessageId,
          threadId,
          runId: normalRunId,
          nodeId: NodeId.make("node-normal"),
          role: "assistant" as const,
          text: "可见助手回复",
          attachments: [],
          streaming: false,
          createdBy: "agent" as const,
          creationSource: "provider" as const,
          createdAt: now,
          updatedAt: now,
        };
        const rolloverMessage = {
          id: rolloverMessageId,
          threadId,
          runId: rolloverRunId,
          nodeId: NodeId.make("node-rollover"),
          role: "assistant" as const,
          text: "内部换芯确认",
          attachments: [],
          streaming: false,
          rolloverKind: "anchor" as const,
          createdBy: "agent" as const,
          creationSource: "provider" as const,
          createdAt: now,
          updatedAt: now,
        };
        const planItem = {
          id: planItemId,
          threadId,
          runId: normalRunId,
          nodeId: NodeId.make("node-normal"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "proposed_plan" as const,
          planId: "plan-pruned",
          markdown: "# 待剪枝的计划",
          streaming: false,
        };
        const reasoningItem = {
          id: reasoningItemId,
          threadId,
          runId: normalRunId,
          nodeId: NodeId.make("node-normal"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "reasoning" as const,
          text: "Internal reasoning that should not be translated",
          streaming: false,
        };

        const claudeShell = {
          id: threadId,
          projectId: ProjectId.make("proj-1"),
          title: "Rollover translation test",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-4-6",
          },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdBy: "user" as const,
          creationSource: "web" as const,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };

        const layer = Translation.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-translation-prune-" })),
          Layer.provide(
            ServerSettings.layerTest({
              translation: {
                endpoint: "https://example.invalid/messages",
                model: "test-model",
              },
            }),
          ),
          Layer.provide(Layer.succeed(DocumentText, {} as DocumentText["Service"])),
          Layer.provide(Layer.succeed(ThreadLaunchService, {} as ThreadLaunchService["Service"])),
          Layer.provide(
            Layer.succeed(ThreadRetentionService.ThreadRetentionService, {
              streamPrunedItems: Stream.unwrap(
                PubSub.subscribe(prunedPubSub).pipe(
                  Effect.tap(() => Deferred.succeed(retentionSubscribed, undefined)),
                  Effect.map(Stream.fromSubscription),
                ),
              ),
              pruneArchivedWorkItems: () =>
                Effect.succeed({ deletedItemCount: 0, deletedNodeCount: 0 }),
              reconcileThreadRetention: () =>
                Effect.succeed({
                  prunedNativeCoreCount: 0,
                  deletedWorkItemCount: 0,
                  deletedNodeCount: 0,
                }),
            }),
          ),
          Layer.provide(
            mockThreadManagement({
              streamDomainEvents: Stream.empty,
              getThreadShell: () => Effect.succeed(claudeShell as never),
              getMessagesById: (_threadId, ids) =>
                Effect.succeed(
                  new Map(
                    [answerMessage, rolloverMessage]
                      .filter((m) => ids.includes(m.id))
                      .map((m) => [m.id, m]),
                  ) as never,
                ),
              getTurnItem: ({ itemId }) =>
                Effect.succeed({
                  item:
                    itemId === planItemId
                      ? planItem
                      : itemId === reasoningItemId
                        ? reasoningItem
                        : null,
                } as never),
              getThreadRecords: (_id, _fields, options) =>
                Effect.succeed({
                  thread: claudeShell,
                  runs: options?.runStatuses?.includes("rolled_back")
                    ? []
                    : [
                        {
                          id: normalRunId,
                          status: "completed",
                          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                          modelSelection: claudeShell.modelSelection,
                        },
                        {
                          id: rolloverRunId,
                          status: "completed",
                          rolloverKind: "anchor",
                          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                          modelSelection: claudeShell.modelSelection,
                        },
                      ],
                  nodes: [],
                  runtimeRequests: [],
                  turnItems: [planItem, reasoningItem],
                  messages: [answerMessage, rolloverMessage],
                } as never),
              getThreadSnapshotWindow: (id) =>
                Effect.fail(new OrchestratorProjectionError({ threadId: id })),
            }),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const translation = yield* Translation.ThreadTranslation;
          yield* Deferred.await(retentionSubscribed);

          const initial = yield* translation
            .observe(
              {
                threadId,
                messageIds: [answerMessageId, rolloverMessageId],
                itemIds: [planItemId, reasoningItemId],
              },
              true,
            )
            .pipe(
              Stream.filter(
                (frame) =>
                  frame.entries.some((e) => e.id === answerMessageId) &&
                  frame.entries.some((e) => e.id === planItemId),
              ),
              Stream.runHead,
            );
          const initialFrame = Option.getOrThrow(initial);
          // Internal rollover messages and reasoning items must never be indexed for translation.
          expect(initialFrame.entries.some((e) => e.id === rolloverMessageId)).toBe(false);
          expect(initialFrame.entries.some((e) => e.id === reasoningItemId)).toBe(false);

          const afterPruneFiber = yield* translation
            .observe(
              {
                threadId,
                messageIds: [answerMessageId],
                itemIds: [planItemId],
              },
              false,
            )
            .pipe(
              Stream.filter(
                (frame) =>
                  frame.entries.some((e) => e.id === answerMessageId) &&
                  !frame.entries.some((e) => e.id === planItemId),
              ),
              Stream.runHead,
              Effect.forkChild,
            );

          yield* Effect.yieldNow;
          yield* PubSub.publish(prunedPubSub, { threadId, itemIds: [planItemId] });

          const afterPrune = Option.getOrThrow(yield* Fiber.join(afterPruneFiber));
          expect(afterPrune.entries.map((e) => e.id)).toEqual([answerMessageId]);
        }).pipe(Effect.provide(layer));
      }),
    ),
);
