import {
  approvalFeedbackTranslationId,
  fileTranslationId,
  MessageId,
  OrchestrationV2Command,
  OrchestrationV2ThreadLaunchInput,
  parseThreadTranslationPayload,
  runtimeRequestAnswerTranslationId,
  ThreadTranslationError,
  isClaudeTranslationInstance,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderUserInputAnswers,
  type RunId,
  type RuntimeRequestId,
  ThreadId,
  type ThreadTranslationControl,
  type ThreadTranslationObserveInput,
  type ThreadTranslationState,
  type TranslatedUserInputAnswerValue,
  type TranslatedUserInputQuestion,
  type UserInputAttachments,
} from "@t3tools/contracts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerConfig from "../config.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId, resolveAttachmentPathById } from "../attachmentStore.ts";
import { hasContextPolicyFile, readContextPolicySync } from "../auxModel/ContextPolicy.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Intake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadRetentionService from "../orchestration-v2/ThreadRetentionService.ts";
import { remoteView } from "./remoteView.ts";
import { verifiedGuestSource } from "./guest.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import {
  readTranslationMemory,
  TranslationStore,
  type TranslationJob,
} from "./TranslationStore.ts";
import {
  needsReadTranslation,
  sourceHash,
  summarize,
  translate,
  translateHtml,
  translateSvg,
  TranslationRequestError,
  isTranslationRequestError,
  type TranslationEndpoint,
} from "./translate.ts";

type TranslatableCommand = Extract<
  OrchestrationV2Command,
  {
    type:
      | "message.dispatch"
      | "queued-run.edit"
      | "runtime-request.respond"
      | "thread.create"
      | "thread.metadata.update";
  }
>;
type DispatchResult = Effect.Success<ReturnType<typeof Intake.dispatchCommand>>;
type LaunchResult = Effect.Success<ReturnType<typeof Intake.launchThread>>;

type DeliveryRequest = (
  | {
      readonly kind: "message";
      readonly value: TranslatableCommand;
      readonly managesProviders: boolean;
    }
  | { readonly kind: "launch"; readonly value: OrchestrationV2ThreadLaunchInput }
) & { readonly claimedPaths?: ReadonlyArray<string>; readonly targetId?: MessageId };
type DeliveryResult =
  | { readonly kind: "message"; readonly result: DispatchResult }
  | { readonly kind: "launch"; readonly result: LaunchResult };

const fail = (message: string) => new ThreadTranslationError({ message });
const jobKey = (thread: string, id: string) => JSON.stringify([thread, id]);
const encodeMemory = (memory: Awaited<ReturnType<typeof summarize>>) => JSON.stringify(memory);
const encodeJson = (value: unknown) => JSON.stringify(value);

const decodeUserInputAnswersOption = Schema.decodeUnknownOption(
  Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.String),
      Schema.Struct({ answers: Schema.Array(Schema.String) }),
    ]),
  ),
);

function normalizeUserInputAnswers(
  raw: ProviderUserInputAnswers,
): Record<string, TranslatedUserInputAnswerValue> | undefined {
  const decoded = decodeUserInputAnswersOption(raw);
  if (Option.isNone(decoded)) return undefined;
  return Object.fromEntries(
    Object.entries(decoded.value).map(([questionId, answer]) => [
      questionId,
      typeof answer === "object" && "answers" in answer ? answer.answers : answer,
    ]),
  );
}

function formatUserInputAnswersSummary(
  answers: Readonly<Record<string, TranslatedUserInputAnswerValue>>,
  feedback?: string,
) {
  const parts: string[] = [];
  for (const value of Object.values(answers)) {
    const line =
      typeof value === "string"
        ? value.trim()
        : value
            .map((entry) => entry.trim())
            .filter(Boolean)
            .join(", ");
    if (line.length > 0) parts.push(line);
  }
  if (feedback?.trim()) parts.push(feedback.trim());
  return parts.join("\n");
}

function hasTranslatableUserInputAnswers(
  answers: Readonly<Record<string, TranslatedUserInputAnswerValue>>,
  opaqueByQuestion: ReadonlyMap<string, ReadonlySet<string>>,
) {
  for (const [questionId, value] of Object.entries(answers)) {
    const opaque = opaqueByQuestion.get(questionId);
    if (typeof value === "string") {
      if (value.trim().length > 0 && !opaque?.has(value)) return true;
    } else if (value.some((entry) => entry.trim().length > 0 && !opaque?.has(entry))) {
      return true;
    }
  }
  return false;
}

function buildUserInputQuestionRecord(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
): Record<string, TranslatedUserInputQuestion> {
  return Object.fromEntries(
    questions.map((question) => [
      question.id,
      {
        header: question.header,
        question: question.question,
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
        })),
      },
    ]),
  );
}

function formatUserInputQuestionsSummary(
  questions: Readonly<Record<string, TranslatedUserInputQuestion>>,
) {
  return Object.values(questions)
    .map((question) => {
      const options = question.options
        .map((option) =>
          option.description && option.description !== option.label
            ? `- ${option.label}: ${option.description}`
            : `- ${option.label}`,
        )
        .join("\n");
      return [question.header, question.question, options].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

function userInputQuestionsNeedReadTranslation(
  questions: Readonly<Record<string, TranslatedUserInputQuestion>>,
) {
  return Object.values(questions).some(
    (question) =>
      needsReadTranslation(question.header) ||
      needsReadTranslation(question.question) ||
      question.options.some(
        (option) => needsReadTranslation(option.label) || needsReadTranslation(option.description),
      ),
  );
}

function observeAssistant(
  db: TranslationStore,
  threadId: ThreadId,
  message: OrchestrationV2ConversationMessage,
  shouldTranslate: boolean,
) {
  if (
    message.role !== "assistant" ||
    message.streaming ||
    message.notification ||
    message.rolloverKind !== undefined ||
    !message.text.trim()
  )
    return;
  db.observe({
    thread: threadId,
    id: message.id,
    role: "assistant",
    original: message.text,
    at: message.createdAt.epochMilliseconds,
    translate: shouldTranslate && needsReadTranslation(message.text),
  });
}

function observeProposedPlan(
  db: TranslationStore,
  threadId: ThreadId,
  item: OrchestrationV2TurnItem,
  shouldTranslate: boolean,
) {
  if (
    item.type !== "proposed_plan" ||
    item.threadId !== threadId ||
    item.parentItemId !== null ||
    item.streaming ||
    !item.markdown.trim()
  )
    return;
  db.observe({
    thread: threadId,
    id: item.id,
    role: "assistant",
    original: item.markdown,
    at: (item.startedAt ?? item.updatedAt).epochMilliseconds,
    translate: shouldTranslate && needsReadTranslation(item.markdown),
  });
}

function observeUserInputRequest(
  db: TranslationStore,
  threadId: ThreadId,
  item: OrchestrationV2TurnItem,
  shouldTranslate: boolean,
) {
  if (
    item.type !== "user_input_request" ||
    item.threadId !== threadId ||
    item.parentItemId !== null ||
    item.questions.length === 0
  )
    return;
  const originalRecord = buildUserInputQuestionRecord(item.questions);
  const payload = JSON.stringify({
    kind: "user_input_questions",
    original: originalRecord,
  });
  db.observe({
    thread: threadId,
    id: item.id,
    role: "assistant",
    original: formatUserInputQuestionsSummary(originalRecord),
    hash: sourceHash(payload),
    payload,
    at: (item.startedAt ?? item.updatedAt).epochMilliseconds,
    translate: shouldTranslate && userInputQuestionsNeedReadTranslation(originalRecord),
  });
}

function observeHtmlRender(
  db: TranslationStore,
  threadId: ThreadId,
  item: OrchestrationV2TurnItem,
  shouldTranslate: boolean,
) {
  if (
    item.type !== "dynamic_tool" ||
    item.status !== "completed" ||
    item.threadId !== threadId ||
    item.parentItemId !== null
  )
    return;
  const htmlRender = htmlRenderFromToolItem(item);
  if (htmlRender === undefined) return;
  const payload = JSON.stringify({
    kind: "html_render",
    originalAttachmentId: htmlRender.attachmentId,
    originalTitle: htmlRender.title,
  });
  db.observe({
    thread: threadId,
    id: item.id,
    role: "assistant",
    original: htmlRender.title,
    hash: sourceHash(payload),
    payload,
    at: (item.startedAt ?? item.updatedAt).epochMilliseconds,
    translate: shouldTranslate,
  });
}

export class ThreadTranslation extends Context.Service<
  ThreadTranslation,
  {
    readonly dispatch: (
      input: TranslatableCommand,
      managesProviders: boolean,
    ) => Effect.Effect<DispatchResult | undefined, ThreadTranslationError>;
    readonly launch: (
      input: OrchestrationV2ThreadLaunchInput,
    ) => Effect.Effect<LaunchResult | undefined, ThreadTranslationError>;
    readonly observe: (
      input: ThreadTranslationObserveInput,
      canOperate: boolean,
    ) => Stream.Stream<ThreadTranslationState, ThreadTranslationError>;
    readonly remote: ReturnType<typeof remoteView>;
    readonly remoteUpdates: (thread: ThreadId) => Stream.Stream<ThreadId>;
    readonly cancelPending: (
      thread: ThreadId,
      id?: string,
    ) => Effect.Effect<void, ThreadTranslationError>;
    readonly isClaudeThread: (thread: ThreadId) => Effect.Effect<boolean>;
    readonly control: (
      input: ThreadTranslationControl,
    ) => Effect.Effect<void, ThreadTranslationError>;
  }
>()("t3/translation/ThreadTranslation") {}

const decodeLaunch = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchInput);
const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const encodeLaunch = Schema.encodeSync(OrchestrationV2ThreadLaunchInput);
const encodeCommand = Schema.encodeSync(OrchestrationV2Command);

function decodeRequest(request: string): DeliveryRequest {
  const encoded = JSON.parse(request) as {
    kind: string;
    value: unknown;
    managesProviders?: boolean;
    claimedPaths?: ReadonlyArray<string>;
    targetId?: MessageId;
  };
  const claims = encoded.claimedPaths === undefined ? {} : { claimedPaths: encoded.claimedPaths };
  if (encoded.kind === "launch") {
    return {
      kind: "launch",
      value: decodeLaunch(encoded.value),
      ...claims,
    };
  }
  const value = decodeCommand(encoded.value);
  if (
    value.type !== "message.dispatch" &&
    value.type !== "queued-run.edit" &&
    value.type !== "runtime-request.respond" &&
    value.type !== "thread.create" &&
    value.type !== "thread.metadata.update"
  )
    throw new Error("Invalid queued translation command");
  return {
    kind: "message",
    value,
    managesProviders: encoded.managesProviders === true,
    ...claims,
    ...(encoded.targetId === undefined ? {} : { targetId: encoded.targetId }),
  };
}

function encodeRequest(request: DeliveryRequest) {
  return JSON.stringify({
    ...request,
    value: request.kind === "message" ? encodeCommand(request.value) : encodeLaunch(request.value),
  });
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const intakeContext = yield* Effect.context<
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | ServerSettings.ServerSettingsService
    | DocumentText.DocumentText
    | ThreadLaunch.ThreadLaunchService
    | ThreadManagement.ThreadManagementService
  >();
  const serverSettings = settings.getSettings.pipe(
    Effect.mapError(() => fail("Could not read translation settings.")),
  );
  const path = paths.join(config.stateDir, "translations.sqlite3");
  let store: TranslationStore | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => store?.close()));
  const changes = yield* PubSub.sliding<ThreadId>(100);
  const remoteChanges = yield* PubSub.sliding<ThreadId>(100);
  const outboundWake = yield* Queue.sliding<void>(1);
  const readWake = yield* Queue.sliding<void>(1);
  const admission = yield* Semaphore.make(1);
  const waiting = new Map<string, Deferred.Deferred<DeliveryResult, ThreadTranslationError>>();
  const active = new Map<string, AbortController>();

  const sameEndpointOrigin = (a: string, b: string): boolean => {
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  };

  const open = Effect.fn("ThreadTranslation.open")(function* () {
    const { translation: configured } = yield* serverSettings;
    let endpoint: TranslationEndpoint | undefined = configured;
    if (configured !== undefined && hasContextPolicyFile(config.stateDir)) {
      const aux = readContextPolicySync(config.stateDir).auxModel;
      if (sameEndpointOrigin(configured.endpoint, aux.endpoint)) {
        endpoint = {
          ...configured,
          models: aux.profiles.translation,
          ...(configured.apiKeyEnv === undefined ? { apiKey: aux.apiKey } : {}),
          retryDelayMs: aux.retryDelayMs,
          thinkingModels: aux.thinkingModels,
          stateDir: config.stateDir,
        };
      }
    }
    const db = yield* Effect.try({
      try: () => (store ??= new TranslationStore(path)),
      catch: () => fail("Could not open the translation database."),
    });
    return { store: db, endpoint };
  });

  const threadShell = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => fail("Could not read the thread provider.")));

  const readUserInputContext = Effect.fn("ThreadTranslation.readUserInputContext")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const records = yield* threads
      .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["user_input_request"] })
      .pipe(Effect.option);
    const opaqueByQuestion = new Map<string, Set<string>>();
    if (records._tag === "None") {
      return { opaqueByQuestion, questionSummary: undefined as string | undefined };
    }
    const item = records.value.turnItems.findLast(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
    );
    if (!item || item.type !== "user_input_request") {
      return { opaqueByQuestion, questionSummary: undefined as string | undefined };
    }
    for (const question of item.questions) {
      const opaque = new Set<string>();
      for (const option of question.options) {
        if (
          option.value !== undefined &&
          option.value !== option.label &&
          !/\p{Script=Han}/u.test(option.value)
        ) {
          opaque.add(option.value);
        }
      }
      if (opaque.size > 0) opaqueByQuestion.set(question.id, opaque);
    }
    const questionSummary = formatUserInputQuestionsSummary(
      buildUserInputQuestionRecord(item.questions),
    );
    return {
      opaqueByQuestion,
      questionSummary: questionSummary.length > 0 ? questionSummary : undefined,
    };
  });

  const requestSelection = Effect.fn("ThreadTranslation.requestSelection")(function* (
    request: DeliveryRequest,
  ) {
    if (request.kind === "launch") return request.value.modelSelection;
    const value = request.value;
    if (value.type === "thread.create") return value.modelSelection;
    if (
      (value.type === "message.dispatch" || value.type === "queued-run.edit") &&
      value.modelSelection
    )
      return value.modelSelection;
    if (value.type === "queued-run.edit") {
      const records = yield* threads
        .getThreadRecords(value.threadId, ["runs"], { runIds: [value.runId] })
        .pipe(Effect.mapError(() => fail("Could not read the queued run.")));
      const run = records.runs.find((candidate) => candidate.id === value.runId);
      if (run) {
        const messages = yield* threads
          .getMessagesById(value.threadId, [run.userMessageId])
          .pipe(Effect.mapError(() => fail("Could not read the queued message.")));
        if (!messages.get(run.userMessageId)?.followsThreadSelection) return run.modelSelection;
      }
    }
    if (value.type === "runtime-request.respond") {
      const records = yield* threads
        .getThreadRecords(value.threadId, ["runtimeRequests", "nodes", "runs"])
        .pipe(Effect.option);
      if (records._tag === "Some") {
        const pending = records.value.runtimeRequests.find((item) => item.id === value.requestId);
        const node =
          pending === undefined
            ? undefined
            : records.value.nodes.find((candidate) => candidate.id === pending.nodeId);
        const run =
          node?.runId == null
            ? undefined
            : records.value.runs.find((candidate) => candidate.id === node.runId);
        if (run) return run.modelSelection;
      }
    }
    return (yield* threadShell(value.threadId))?.modelSelection;
  });

  const notify = (threadId: ThreadId) => PubSub.publish(changes, threadId).pipe(Effect.asVoid);

  const deliver = Effect.fn("ThreadTranslation.deliver")(
    function* (
      request: DeliveryRequest,
      text: string,
      original: string,
      rawPayload: string | null = null,
    ) {
      if (request.kind === "message") {
        const value = request.value;
        if (value.type === "runtime-request.respond") {
          const payload = parseThreadTranslationPayload(rawPayload);
          if (value.answers !== undefined) {
            if (payload?.kind !== "user_input_answers" || payload.translated === undefined) {
              return yield* fail("Missing translated answers for runtime request.");
            }
            const result = yield* Intake.dispatchCommand(
              {
                ...value,
                answers: payload.translated,
                ...(payload.feedbackTranslated === undefined
                  ? {}
                  : { feedback: payload.feedbackTranslated }),
              },
              { managesProviders: request.managesProviders },
            ).pipe(Effect.provide(intakeContext));
            return { kind: "message", result } as const;
          }
          const result = yield* Intake.dispatchCommand(
            {
              ...value,
              ...(value.feedback === undefined ? {} : { feedback: text }),
            },
            { managesProviders: request.managesProviders },
          ).pipe(Effect.provide(intakeContext));
          return { kind: "message", result } as const;
        }
        if (value.type === "thread.create") {
          const result = yield* Intake.dispatchCommand(
            {
              ...value,
              ...(value.initialMessage === undefined
                ? {}
                : { initialMessage: { ...value.initialMessage, text } }),
            },
            { managesProviders: request.managesProviders },
          ).pipe(Effect.provide(intakeContext));
          return { kind: "message", result } as const;
        }
        if (value.type === "thread.metadata.update") {
          const result = yield* Intake.dispatchCommand(
            {
              ...value,
              ...(value.continuation === undefined
                ? {}
                : { continuation: { ...value.continuation, text } }),
            },
            { managesProviders: request.managesProviders },
          ).pipe(Effect.provide(intakeContext));
          return { kind: "message", result } as const;
        }
        const { manualComposer: _manual, ...message } = value;
        const result = yield* Intake.dispatchCommand(
          {
            ...message,
            text,
            ...(message.type === "message.dispatch" && message.guestMessageId !== undefined
              ? verifiedGuestSource(original)
              : {}),
          },
          {
            managesProviders: request.managesProviders,
          },
        ).pipe(Effect.provide(intakeContext));
        return { kind: "message", result } as const;
      }
      const { manualComposer: _manual, ...value } = request.value;
      const workspaceStrategy = yield* launches.resolveClientWorkspaceStrategy(value);
      yield* launches.checkWorktreeBase({
        commandId: value.commandId,
        projectId: value.projectId,
        workspaceStrategy,
      });
      const result = yield* Intake.launchThread({
        commandId: value.commandId,
        projectId: value.projectId,
        title: value.title,
        modelSelection: value.modelSelection,
        runtimeMode: value.runtimeMode,
        interactionMode: value.interactionMode,
        workspaceStrategy,
        ...(value.threadId === undefined ? {} : { threadId: value.threadId }),
        ...(value.reuseExistingThread === undefined
          ? {}
          : { reuseExistingThread: value.reuseExistingThread }),
        ...(value.generateTitle === undefined ? {} : { generateTitle: value.generateTitle }),
        ...(value.initialMessage === undefined
          ? {}
          : {
              initialMessage: {
                text,
                attachments: value.initialMessage.attachments,
                ...(value.initialMessage.messageId === undefined
                  ? {}
                  : { messageId: value.initialMessage.messageId }),
                ...(value.initialMessage.context === undefined
                  ? {}
                  : { context: value.initialMessage.context }),
              },
            }),
        createdBy: "user",
        creationSource: value.creationSource ?? "web",
      }).pipe(Effect.provide(intakeContext));
      return { kind: "launch", result } as const;
    },
    Effect.mapError((error) => fail(error.message)),
  );

  const settle = Effect.fn("ThreadTranslation.settle")(function* (
    job: Pick<TranslationJob, "command">,
    result: Exit.Exit<DeliveryResult, ThreadTranslationError>,
  ) {
    const deferred = job.command === null ? undefined : waiting.get(job.command);
    if (deferred !== undefined) {
      waiting.delete(job.command!);
      yield* Deferred.done(deferred, result);
    }
  });

  const removeHistory = Effect.fn("ThreadTranslation.removeHistory")(function* (
    db: TranslationStore,
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) {
    const records =
      runIds === undefined
        ? undefined
        : yield* threads.getThreadRecords(threadId, ["messages", "turnItems"], {
            messageRunIds: runIds,
            turnItemRunIds: runIds,
          });
    const ids = records && [
      ...records.messages.map((item) => item.id),
      ...records.turnItems.flatMap((item) => [
        item.id,
        ...(item.type === "user_input_request"
          ? [runtimeRequestAnswerTranslationId(item.requestId)]
          : item.type === "approval_request"
            ? [approvalFeedbackTranslationId(item.requestId)]
            : []),
      ]),
    ];
    for (const job of db.removeHistory(threadId, ids)) {
      active.get(jobKey(threadId, job.id))?.abort();
      if (job.delivery === "pending" && job.request !== null) {
        yield* AttachmentClaims.releaseClaimedAttachments(
          decodeRequest(job.request).claimedPaths ?? [],
        ).pipe(Effect.provide(intakeContext));
      }
      yield* settle(job, Exit.fail(fail("The conversation history was removed.")));
    }
    yield* notify(threadId);
    yield* PubSub.publish(remoteChanges, threadId);
  });

  const removePrunedItems = Effect.fn("ThreadTranslation.removePrunedItems")(function* (
    db: TranslationStore,
    threadId: ThreadId,
    itemIds: ReadonlyArray<string>,
  ) {
    const removed = db.removeItems(threadId, itemIds);
    if (removed.length === 0) return;
    for (const job of removed) {
      active.get(jobKey(threadId, job.id))?.abort();
    }
    yield* notify(threadId);
    yield* PubSub.publish(remoteChanges, threadId);
  });

  const reconcileHistory = Effect.fn("ThreadTranslation.reconcileHistory")(function* () {
    const { store: db } = yield* open();
    for (const key of db.threadIds()) {
      const threadId = ThreadId.make(key);
      // A launch blocked on its first translation has no T3 thread yet.
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], {
          runStatuses: ["rolled_back"],
        })
        .pipe(Effect.option);
      if (records._tag === "None") continue;
      if (records.value.thread.deletedAt !== null) yield* removeHistory(db, threadId);
      else {
        if (records.value.runs.length > 0) {
          yield* removeHistory(
            db,
            threadId,
            records.value.runs.map((run) => run.id),
          );
        }
        const readIds = db.readIds(threadId);
        if (readIds.length > 0) {
          const existing = yield* threads
            .getThreadRecords(threadId, ["messages", "turnItems"], {})
            .pipe(Effect.option);
          if (existing._tag === "Some") {
            const liveIds = new Set<string>([
              ...existing.value.messages.map((message) => message.id),
              ...existing.value.turnItems.map((item) => item.id),
            ]);
            const orphanIds = readIds.filter((id) => !liveIds.has(id));
            if (orphanIds.length > 0) {
              yield* removePrunedItems(db, threadId, orphanIds);
            }
          }
        }
      }
    }
  });

  const processJob = Effect.fn("ThreadTranslation.processJob")(function* (
    db: TranslationStore,
    job: TranslationJob,
    endpoint: TranslationEndpoint | undefined,
  ) {
    const threadId = job.thread as ThreadId;
    let deliveryRequest: DeliveryRequest | undefined;
    if (job.request !== null) {
      const request = decodeRequest(job.request);
      const selection = yield* requestSelection(request);
      if (
        !selection ||
        !isClaudeTranslationInstance(
          (yield* serverSettings).providerInstances,
          selection.instanceId,
        )
      ) {
        if (db.cancel(threadId, job.id)) {
          yield* AttachmentClaims.releaseClaimedAttachments(request.claimedPaths ?? []).pipe(
            Effect.provide(intakeContext),
          );
          yield* settle(job, Exit.fail(fail("Message cancelled because its provider changed.")));
          yield* notify(threadId);
        }
        return;
      }
      if (!job.claude_scope) db.verifyUser(threadId, job.id);
      deliveryRequest =
        request.kind === "message" &&
        (request.value.type === "message.dispatch" || request.value.type === "queued-run.edit")
          ? { ...request, value: { ...request.value, modelSelection: selection } }
          : request;
    }
    if (job.status === "ready" && deliveryRequest !== undefined && job.text !== null) {
      if (!db.takeForDelivery(job)) return;
      yield* notify(threadId);
      const result = yield* Effect.exit(
        deliver(deliveryRequest, job.text, job.original, job.payload),
      );
      if (Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)) return;
      db.settleDelivery(job, Exit.isSuccess(result));
      if (Exit.isSuccess(result)) {
        db.checkpoint(threadId);
        yield* Queue.offer(readWake, undefined);
      }
      yield* settle(job, result);
      yield* notify(threadId);
      return;
    }
    if (!db.setWorking(job)) return;
    const answerContext =
      deliveryRequest?.kind === "message" &&
      deliveryRequest.value.type === "runtime-request.respond" &&
      deliveryRequest.value.answers !== undefined
        ? yield* readUserInputContext(threadId, deliveryRequest.value.requestId)
        : undefined;
    const structuredJob = parseThreadTranslationPayload(job.payload);
    const htmlRenderAttachmentPath =
      job.role === "assistant" && structuredJob?.kind === "html_render"
        ? resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: structuredJob.originalAttachmentId,
          })
        : undefined;
    const htmlRenderSource = htmlRenderAttachmentPath
      ? yield* fileSystem
          .readFileString(htmlRenderAttachmentPath)
          .pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- A cancellation RPC can abort a job in another fiber.
    const controller = new AbortController();
    const key = jobKey(job.thread, job.id);
    active.set(key, controller);
    yield* notify(threadId);
    const result = yield* Effect.tryPromise({
      try: async (
        signal,
      ): Promise<{
        readonly text: string;
        readonly payload?: string;
        readonly translatedHtml?: string;
      }> => {
        if (endpoint === undefined)
          throw new TranslationRequestError({
            message: "The translation endpoint is not configured.",
          });
        const abort = AbortSignal.any([signal, controller.signal]);
        const checkpoint = db.memoryBefore(job);
        const memory = readTranslationMemory(checkpoint);
        if (job.role === "memory")
          return {
            text: encodeMemory(
              await summarize(endpoint, memory, db.context(job, 24, checkpoint), abort),
            ),
          };
        const history = db.context(job, 8);
        const structured = parseThreadTranslationPayload(job.payload);
        if (job.role === "user" && structured?.kind === "user_input_answers") {
          const answerHistory =
            answerContext?.questionSummary &&
            history.at(-1)?.original !== answerContext.questionSummary
              ? [
                  ...history,
                  { role: "assistant" as const, original: answerContext.questionSummary },
                ]
              : history;
          const translatedAnswers: Record<string, TranslatedUserInputAnswerValue> = {};
          for (const [questionId, value] of Object.entries(structured.original)) {
            const opaque = answerContext?.opaqueByQuestion.get(questionId);
            if (typeof value === "string") {
              translatedAnswers[questionId] =
                !value.trim() || opaque?.has(value)
                  ? value
                  : await translate(
                      endpoint,
                      { source: value, role: "user", history: answerHistory, memory },
                      abort,
                    );
            } else {
              const items: string[] = [];
              for (const entry of value) {
                items.push(
                  !entry.trim() || opaque?.has(entry)
                    ? entry
                    : await translate(
                        endpoint,
                        { source: entry, role: "user", history: answerHistory, memory },
                        abort,
                      ),
                );
              }
              translatedAnswers[questionId] = items;
            }
          }
          const feedbackTranslated =
            structured.feedbackOriginal === undefined
              ? undefined
              : structured.feedbackOriginal.trim()
                ? await translate(
                    endpoint,
                    {
                      source: structured.feedbackOriginal,
                      role: "user",
                      history: answerHistory,
                      memory,
                    },
                    abort,
                  )
                : structured.feedbackOriginal;
          return {
            text: formatUserInputAnswersSummary(translatedAnswers, feedbackTranslated),
            payload: encodeJson({
              kind: "user_input_answers",
              original: structured.original,
              translated: translatedAnswers,
              ...(structured.feedbackOriginal === undefined
                ? {}
                : { feedbackOriginal: structured.feedbackOriginal, feedbackTranslated }),
            }),
          };
        }
        if (job.role === "assistant" && structured?.kind === "user_input_questions") {
          const translatedQuestions: Record<string, TranslatedUserInputQuestion> = {};
          for (const [questionId, question] of Object.entries(structured.original)) {
            const header = needsReadTranslation(question.header)
              ? await translate(
                  endpoint,
                  { source: question.header, role: "assistant", history, memory },
                  abort,
                )
              : question.header;
            const promptText = needsReadTranslation(question.question)
              ? await translate(
                  endpoint,
                  { source: question.question, role: "assistant", history, memory },
                  abort,
                )
              : question.question;
            const options: Array<{ readonly label: string; readonly description: string }> = [];
            for (const option of question.options) {
              const label = needsReadTranslation(option.label)
                ? await translate(
                    endpoint,
                    { source: option.label, role: "assistant", history, memory },
                    abort,
                  )
                : option.label;
              const description =
                option.description === option.label
                  ? label
                  : needsReadTranslation(option.description)
                    ? await translate(
                        endpoint,
                        { source: option.description, role: "assistant", history, memory },
                        abort,
                      )
                    : option.description;
              options.push({ label, description });
            }
            translatedQuestions[questionId] = { header, question: promptText, options };
          }
          return {
            text: formatUserInputQuestionsSummary(translatedQuestions),
            payload: encodeJson({
              kind: "user_input_questions",
              original: structured.original,
              translated: translatedQuestions,
            }),
          };
        }
        if (job.role === "assistant" && structured?.kind === "html_render") {
          if (htmlRenderSource === undefined) {
            throw new TranslationRequestError({
              message: "The HTML render attachment could not be read.",
            });
          }
          const translatedHtml = await translateHtml(endpoint, htmlRenderSource, abort);
          const translatedTitle = needsReadTranslation(structured.originalTitle)
            ? await translate(
                endpoint,
                { source: structured.originalTitle, role: "assistant", history, memory },
                abort,
              )
            : structured.originalTitle;
          return {
            text: translatedTitle,
            ...(translatedHtml !== htmlRenderSource ? { translatedHtml } : {}),
            payload: encodeJson({
              kind: "html_render",
              originalAttachmentId: structured.originalAttachmentId,
              originalTitle: structured.originalTitle,
              translatedTitle,
            }),
          };
        }
        if (job.id.startsWith("file:")) {
          if (/\.svg$/i.test(job.id)) {
            return {
              text: await translateSvg(endpoint, job.original, abort),
            };
          }
          if (/\.html?$/i.test(job.id)) {
            return {
              text: await translateHtml(endpoint, job.original, abort),
            };
          }
          return {
            text: await translate(
              endpoint,
              {
                source: job.original,
                role: "assistant",
                history: [],
                memory: readTranslationMemory(undefined),
              },
              abort,
            ),
          };
        }
        return {
          text: await translate(
            endpoint,
            { source: job.original, role: job.role, history, memory },
            abort,
          ),
        };
      },
      catch: (cause) =>
        isTranslationRequestError(cause)
          ? cause.message
          : cause instanceof SyntaxError
            ? "Invalid JSON in the translation response."
            : cause instanceof DOMException && cause.name === "TimeoutError"
              ? "The translation request timed out."
              : "The translation request could not be completed.",
    }).pipe(Effect.result, Effect.ensuring(Effect.sync(() => active.delete(key))));
    let finishedText = result._tag === "Success" ? result.success.text : null;
    let finishedPayload = result._tag === "Success" ? result.success.payload : undefined;
    if (
      result._tag === "Success" &&
      result.success.translatedHtml !== undefined &&
      structuredJob?.kind === "html_render"
    ) {
      const translatedAttachmentId = createAttachmentId(threadId, "html");
      const targetPath =
        translatedAttachmentId === null
          ? null
          : resolveAttachmentRelativePath({
              attachmentsDir: config.attachmentsDir,
              relativePath: `${translatedAttachmentId}.html`,
            });
      const written =
        translatedAttachmentId !== null && targetPath !== null
          ? yield* fileSystem.writeFileString(targetPath, result.success.translatedHtml).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
          : false;
      if (written && translatedAttachmentId !== null) {
        finishedPayload = encodeJson({
          kind: "html_render",
          originalAttachmentId: structuredJob.originalAttachmentId,
          originalTitle: structuredJob.originalTitle,
          translatedAttachmentId,
          translatedTitle: result.success.text,
        });
      } else {
        finishedText = null;
        finishedPayload = undefined;
      }
    }
    const now = (yield* DateTime.now).epochMilliseconds;
    if (db.finish(job, finishedText, now, finishedPayload)) {
      if (
        finishedText !== null &&
        job.role === "assistant" &&
        (finishedText !== job.original || finishedPayload !== undefined)
      ) {
        yield* PubSub.publish(remoteChanges, threadId);
      }
      if (result._tag === "Failure" && job.attempts === 0) {
        yield* Effect.logWarning("Translation failed and will retry.", {
          threadId,
          entryId: job.id,
          role: job.role,
          reason: result.failure,
        });
      }
      yield* notify(threadId);
    }
  });

  const work = (outbound: boolean, wake: Queue.Queue<void>) =>
    Effect.forever(
      Effect.gen(function* () {
        const current = yield* open();
        const now = (yield* DateTime.now).epochMilliseconds;
        const job = current.store.next(outbound);
        if (job === undefined) {
          yield* Queue.take(wake);
        } else if (job.retry_at > now) {
          yield* Queue.take(wake).pipe(
            Effect.timeoutOrElse({
              duration: job.retry_at - now,
              orElse: () => Effect.void,
            }),
          );
        } else {
          yield* processJob(current.store, job, current.endpoint);
        }
      }).pipe(Effect.catch(() => Effect.sleep("1 second"))),
    );
  yield* forkParked(
    threads.streamDomainEvents.pipe(
      Stream.runForEach((event) => {
        if (!store) return Effect.void;
        if (event.type === "thread.deleted") return removeHistory(store, event.threadId);
        if (event.type === "run.updated" && event.payload.status === "rolled_back")
          return removeHistory(store, event.threadId, [event.payload.id]);
        return Effect.void;
      }),
      Effect.tapError((cause) =>
        Effect.logWarning("Translation history subscription failed", { cause }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- Background event watcher stays alive for the server lifetime.
      Effect.retry({ schedule: Schedule.spaced("1 second") }),
    ),
  );
  const retention = yield* Effect.serviceOption(ThreadRetentionService.ThreadRetentionService);
  if (Option.isSome(retention)) {
    yield* forkParked(
      retention.value.streamPrunedItems.pipe(
        Stream.runForEach((event) => {
          if (!store || event.itemIds.length === 0) return Effect.void;
          return removePrunedItems(store, event.threadId, event.itemIds);
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Translation pruned-item subscription failed", { cause }),
        ),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- Background retention watcher stays alive for the server lifetime.
        Effect.retry({ schedule: Schedule.spaced("1 second") }),
      ),
    );
  }
  yield* forkParked(
    reconcileHistory().pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- Background history reconciliation retries until SQLite/state is ready.
      Effect.retry({ schedule: Schedule.spaced("1 second") }),
      Effect.andThen(
        Effect.all([work(true, outboundWake), work(false, readWake)], { concurrency: 2 }),
      ),
    ),
  );

  const prepare = Effect.fn("ThreadTranslation.prepare")(
    function* (request: DeliveryRequest) {
      const threadId = request.value.threadId;
      if (threadId === undefined) return request;
      if (
        request.kind === "message" &&
        request.value.type === "runtime-request.respond" &&
        request.value.attachmentsByQuestionId !== undefined
      ) {
        const incomingByQuestionId = request.value.attachmentsByQuestionId;
        yield* AttachmentClaims.validateAttachmentLimits(
          Object.values(incomingByQuestionId).flat(),
        );
        const claimedPaths: string[] = [];
        const attachmentsByQuestionId = yield* Effect.gen(function* () {
          const claimedMap: UserInputAttachments = {};
          for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
            const claimed = yield* AttachmentClaims.claimPendingAttachments({
              threadId,
              attachments,
            }).pipe(Effect.provide(intakeContext));
            claimedPaths.push(...claimed.claimedPaths);
            Object.defineProperty(claimedMap, questionId, {
              value: claimed.attachments,
              enumerable: true,
            });
          }
          return claimedMap;
        }).pipe(
          Effect.onError(() =>
            AttachmentClaims.releaseClaimedAttachments(claimedPaths).pipe(
              Effect.provide(intakeContext),
            ),
          ),
        );
        const claims = claimedPaths.length === 0 ? {} : { claimedPaths };
        return {
          ...request,
          ...claims,
          value: { ...request.value, attachmentsByQuestionId },
        };
      }
      if (request.kind === "message" && request.value.type === "thread.create") {
        const message = request.value.initialMessage;
        if (message?.attachments === undefined) return request;
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId,
          attachments: message.attachments,
        }).pipe(Effect.provide(intakeContext));
        const context = remapComposerContextAttachments(
          message.context,
          message.attachments,
          claimed.attachments,
        );
        const claims =
          claimed.claimedPaths.length === 0 ? {} : { claimedPaths: claimed.claimedPaths };
        return {
          ...request,
          ...claims,
          value: {
            ...request.value,
            initialMessage: {
              ...message,
              attachments: claimed.attachments,
              ...(context === undefined ? {} : { context }),
            },
          },
        };
      }
      if (request.kind === "launch") {
        const message = request.value.initialMessage;
        if (message?.attachments === undefined) return request;
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId,
          attachments: message.attachments,
        }).pipe(Effect.provide(intakeContext));
        const context = remapComposerContextAttachments(
          message.context,
          message.attachments,
          claimed.attachments,
        );
        const claims =
          claimed.claimedPaths.length === 0 ? {} : { claimedPaths: claimed.claimedPaths };
        return {
          ...request,
          ...claims,
          value: {
            ...request.value,
            initialMessage: {
              ...message,
              attachments: claimed.attachments,
              ...(context === undefined ? {} : { context }),
            },
          },
        };
      }
      if (request.value.type !== "message.dispatch" && request.value.type !== "queued-run.edit") {
        return request;
      }
      const message = request.value;
      if (message.attachments === undefined) return request;
      const claimed = yield* AttachmentClaims.claimPendingAttachments({
        threadId,
        attachments: message.attachments,
      }).pipe(Effect.provide(intakeContext));
      const context = remapComposerContextAttachments(
        message.context,
        message.attachments,
        claimed.attachments,
      );
      const updated = {
        attachments: claimed.attachments,
        ...(context === undefined ? {} : { context }),
      };
      const claims =
        claimed.claimedPaths.length === 0 ? {} : { claimedPaths: claimed.claimedPaths };
      return { ...request, ...claims, value: { ...message, ...updated } };
    },
    Effect.mapError((error) => fail(error.message)),
  );

  const indexClaudeSources = Effect.fn("ThreadTranslation.indexClaudeSources")(function* (
    db: TranslationStore,
    threadId: ThreadId,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    shouldTranslate: boolean,
  ) {
    const translatableItems = items.filter(
      (item) =>
        item.type === "proposed_plan" ||
        item.type === "user_input_request" ||
        (item.type === "dynamic_tool" &&
          item.status === "completed" &&
          htmlRenderFromToolItem(item) !== undefined),
    );
    const runIds = [
      ...new Set(
        [...messages, ...translatableItems].flatMap((source) =>
          source.runId ? [source.runId] : [],
        ),
      ),
    ];
    if (runIds.length === 0) return;
    const { providerInstances } = yield* serverSettings;
    const records = yield* threads
      .getThreadRecords(threadId, ["runs"], { runIds })
      .pipe(Effect.mapError(() => fail("Could not read the message providers.")));
    if (records.thread.deletedAt != null) return;
    const claudeRuns = new Set(
      records.runs
        .filter(
          (run) =>
            run.status !== "rolled_back" &&
            run.rolloverKind === undefined &&
            isClaudeTranslationInstance(providerInstances, run.providerInstanceId),
        )
        .map((run) => run.id),
    );
    for (const message of messages) {
      if (!message.runId || !claudeRuns.has(message.runId)) continue;
      if (message.rolloverKind !== undefined) continue;
      if (message.role === "user") db.verifyUser(threadId, message.id);
      else observeAssistant(db, threadId, message, shouldTranslate);
    }
    for (const item of translatableItems) {
      if (!item.runId || !claudeRuns.has(item.runId)) continue;
      if (item.type === "proposed_plan") observeProposedPlan(db, threadId, item, shouldTranslate);
      else if (item.type === "user_input_request")
        observeUserInputRequest(db, threadId, item, shouldTranslate);
      else if (item.type === "dynamic_tool") observeHtmlRender(db, threadId, item, shouldTranslate);
    }
  });

  const seedRecentContext = Effect.fn("ThreadTranslation.seedRecentContext")(function* (
    db: TranslationStore,
    threadId: ThreadId,
  ) {
    const snapshot = yield* threads
      .getThreadSnapshotWindow(threadId, { rowLimit: 36 })
      .pipe(Effect.option);
    if (snapshot._tag === "None") return;
    const { projection } = snapshot.value;
    if (projection.thread.lineage.relationshipToParent === "subagent") return;
    yield* indexClaudeSources(db, threadId, projection.messages, projection.turnItems, false);
  });

  const admit = Effect.fn("ThreadTranslation.admit")(function* (request: DeliveryRequest) {
    const threadId = request.value.threadId;
    const commandId = request.value.commandId;
    const selection = yield* requestSelection(request);
    if (
      !selection ||
      !isClaudeTranslationInstance((yield* serverSettings).providerInstances, selection.instanceId)
    )
      return;

    let messageId: MessageId | undefined;
    let source = "";
    let expectedHash: string | undefined;
    let initialPayload: string | null = null;
    let shouldTranslate = false;

    if (request.kind === "launch") {
      if (!request.value.initialMessage) return;
      messageId = request.value.initialMessage.messageId;
      source = request.value.initialMessage.text;
      shouldTranslate = source.trim().length > 0;
    } else if (request.value.type === "queued-run.edit") {
      messageId = MessageId.make(`edit:${request.value.commandId}`);
      source = request.value.text;
      shouldTranslate = source.trim().length > 0;
    } else if (request.value.type === "thread.create") {
      if (!request.value.initialMessage) return;
      messageId = request.value.initialMessage.messageId;
      source = request.value.initialMessage.text;
      shouldTranslate = source.trim().length > 0;
    } else if (request.value.type === "thread.metadata.update") {
      if (!request.value.continuation) return;
      messageId = request.value.continuation.messageId;
      source = request.value.continuation.text;
      shouldTranslate = source.trim().length > 0;
    } else if (request.value.type === "runtime-request.respond") {
      const hasFeedback =
        request.value.feedback !== undefined && request.value.feedback.trim().length > 0;
      if (request.value.answers !== undefined) {
        const normalized = normalizeUserInputAnswers(request.value.answers);
        if (normalized === undefined) return;
        const { opaqueByQuestion } = yield* readUserInputContext(
          request.value.threadId,
          request.value.requestId,
        );
        messageId = runtimeRequestAnswerTranslationId(request.value.requestId);
        source = formatUserInputAnswersSummary(normalized, request.value.feedback);
        expectedHash = sourceHash(
          encodeJson({
            answers: normalized,
            ...(request.value.feedback === undefined ? {} : { feedback: request.value.feedback }),
          }),
        );
        shouldTranslate =
          hasTranslatableUserInputAnswers(normalized, opaqueByQuestion) || hasFeedback;
        initialPayload = encodeJson({
          kind: "user_input_answers",
          original: normalized,
          ...(shouldTranslate ? {} : { translated: normalized }),
          ...(request.value.feedback === undefined
            ? {}
            : {
                feedbackOriginal: request.value.feedback,
                ...(shouldTranslate ? {} : { feedbackTranslated: request.value.feedback }),
              }),
        });
      } else if (hasFeedback) {
        messageId = approvalFeedbackTranslationId(request.value.requestId);
        source = request.value.feedback!;
        shouldTranslate = true;
      } else {
        return;
      }
    } else {
      messageId = request.value.messageId;
      source = request.value.text;
      shouldTranslate = source.trim().length > 0;
    }

    if (messageId === undefined || threadId === undefined)
      return yield* fail("A manual send requires a thread ID and message ID.");
    const { store: db } = yield* open();
    const prior = db.byCommand(commandId);
    if (
      request.kind === "message" &&
      request.value.type === "message.dispatch" &&
      request.value.guestMessageId !== undefined
    ) {
      const guestId = request.value.guestMessageId;
      const previous = prior?.request ? decodeRequest(prior.request) : undefined;
      if (
        previous?.kind === "message" &&
        previous.value.type === "message.dispatch" &&
        previous.value.guestMessageId === guestId
      ) {
        source = prior!.original;
      } else {
        const { projection } = yield* threads
          .getThreadSnapshotWindow(threadId, { rowLimit: 1 })
          .pipe(Effect.mapError(() => fail("Could not read the guest message.")));
        const guest = projection.thread.guestShare?.messages.find(
          (message) => message.id === guestId && message.status === "pending",
        );
        if (!guest || prior) return yield* fail("This guest message is no longer pending.");
        source = guest.text;
      }
      shouldTranslate = source.trim().length > 0;
    }
    const hash = expectedHash ?? sourceHash(source);
    if (
      prior !== undefined &&
      (prior.hash !== hash || prior.thread !== threadId || prior.id !== messageId)
    ) {
      return yield* fail("This translation command was already used for a different message.");
    }
    if (prior?.status === "cancelled") return yield* fail("Message cancelled.");
    if (prior?.delivery === "rejected")
      return yield* fail("T3 could not accept the translated message.");
    if (prior?.delivery === "sent" && prior.request !== null && prior.text !== null)
      return { replay: prior } as const;
    const existing = waiting.get(commandId);
    if (existing !== undefined) return { deferred: existing } as const;
    if (prior === undefined) {
      if (db.get(threadId, messageId)?.delivery === "pending") {
        return yield* fail("This message already has a pending translation.");
      }
      const edit =
        request.kind === "message" && request.value.type === "queued-run.edit"
          ? request.value
          : undefined;
      const targetId =
        edit === undefined
          ? undefined
          : (yield* threads
              .getThreadRecords(threadId, ["runs"], {
                runIds: [edit.runId],
              })
              .pipe(Effect.mapError(() => fail("Could not read the queued message.")))).runs.find(
              (run) => run.id === edit.runId && run.status === "queued",
            )?.userMessageId;
      if (edit !== undefined && targetId === undefined)
        return yield* fail("This message is no longer queued.");
      const prepared = yield* prepare({
        ...request,
        ...(targetId === undefined ? {} : { targetId }),
      });
      if (shouldTranslate) yield* seedRecentContext(db, threadId);
      const job = db.enqueue({
        thread: threadId,
        id: messageId,
        source,
        hash,
        payload: initialPayload,
        command: commandId,
        request: encodeRequest(prepared),
        translate: shouldTranslate,
        at: (yield* DateTime.now).epochMilliseconds,
      });
      if (job.command !== commandId) return yield* fail("This message already has a translation.");
    }
    const deferred = yield* Deferred.make<DeliveryResult, ThreadTranslationError>();
    waiting.set(commandId, deferred);
    yield* notify(threadId);
    yield* Queue.offer(outboundWake, undefined);
    return { deferred } as const;
  });

  const submit = Effect.fn("ThreadTranslation.submit")(function* (request: DeliveryRequest) {
    const admitted = yield* admission.withPermits(1)(admit(request));
    if (admitted === undefined) return;
    if ("replay" in admitted)
      return yield* deliver(
        decodeRequest(admitted.replay.request!),
        admitted.replay.text!,
        admitted.replay.original,
        admitted.replay.payload,
      );
    return yield* Deferred.await(admitted.deferred);
  });

  const readSource = Effect.fn("ThreadTranslation.readSource")(function* (
    db: TranslationStore,
    input: ThreadTranslationObserveInput,
  ) {
    const messages = yield* threads
      .getMessagesById(input.threadId, input.messageIds)
      .pipe(Effect.option);
    const items: OrchestrationV2TurnItem[] = [];
    for (const itemId of input.itemIds) {
      const result = yield* threads
        .getTurnItem({ threadId: input.threadId, itemId })
        .pipe(Effect.option);
      const item = result._tag === "Some" ? result.value.item : null;
      if (item !== null) items.push(item);
    }
    yield* indexClaudeSources(
      db,
      input.threadId,
      messages._tag === "Some" ? [...messages.value.values()] : [],
      items,
      true,
    );
    db.checkpoint(input.threadId);
    yield* notify(input.threadId);
    yield* Queue.offer(readWake, undefined);
  });

  const observe = (input: ThreadTranslationObserveInput, canOperate: boolean) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { store: db } = yield* open();
        const ids = [...input.messageIds, ...input.itemIds];
        const subscription = yield* PubSub.subscribe(changes);
        let indexed = false;
        const snapshot = Effect.gen(function* () {
          const config = yield* serverSettings;
          const fileOnly = ids.length > 0 && ids.every((id) => id.startsWith("file:"));
          if (fileOnly) {
            const available = config.translation !== undefined;
            return {
              available,
              enabled: available,
              entries: db.entries(input.threadId, ids),
            };
          }
          const shell = yield* threadShell(input.threadId);
          const claude =
            shell !== null &&
            shell.lineage.relationshipToParent !== "subagent" &&
            isClaudeTranslationInstance(config.providerInstances, shell.modelSelection.instanceId);
          const available = claude && config.translation !== undefined;
          if (!claude && (ids.length > 0 || !db.hasPending(input.threadId))) {
            return { available: false, enabled: false, entries: [] };
          }
          const enabled = available && db.enabled(input.threadId);
          if (canOperate && enabled && !indexed && ids.length > 0) {
            indexed = true;
            yield* readSource(db, input);
          } else if (!enabled) {
            indexed = false;
          }
          return {
            available,
            enabled,
            entries: db.entries(input.threadId, ids),
          };
        });
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((threadId) => threadId === input.threadId),
            Stream.mapEffect(() => snapshot),
          ),
        ).pipe(
          Stream.changesWith(
            (a, b) =>
              a.available === b.available &&
              a.enabled === b.enabled &&
              a.entries.length === b.entries.length &&
              a.entries.every(
                (entry, index) =>
                  entry.id === b.entries[index]?.id &&
                  entry.revision === b.entries[index]?.revision &&
                  entry.text === b.entries[index]?.text &&
                  entry.original === b.entries[index]?.original &&
                  entry.payload === b.entries[index]?.payload,
              ),
          ),
        );
      }),
    );

  const control = Effect.fn("ThreadTranslation.control")(function* ({
    threadId,
    action,
  }: ThreadTranslationControl) {
    const { store: db, endpoint } = yield* open();
    if (
      action.type !== "cancel" &&
      action.type !== "translateFile" &&
      action.type !== "removeFile"
    ) {
      const shell = yield* threadShell(threadId);
      if (
        !shell ||
        !isClaudeTranslationInstance(
          (yield* serverSettings).providerInstances,
          shell.modelSelection.instanceId,
        )
      ) {
        return yield* fail("Conversation translation is available only for Claude Code.");
      }
    }
    if (action.type === "setEnabled") {
      if (!endpoint) return yield* fail("The translation endpoint is not configured.");
      db.setEnabled(threadId, action.enabled);
      yield* PubSub.publish(remoteChanges, threadId);
      yield* Queue.offer(readWake, undefined);
    } else if (action.type === "translateFile") {
      if (!endpoint) return yield* fail("The translation endpoint is not configured.");
      const id = fileTranslationId(action.path);
      const now = (yield* DateTime.now).epochMilliseconds;
      db.observe({
        thread: threadId,
        id,
        role: "assistant",
        original: action.content,
        at: now,
        translate: true,
      });
      const existing = db.get(threadId, id);
      if (existing && existing.status === "failed") {
        db.retry(threadId, id);
      }
      yield* Queue.offer(readWake, undefined);
    } else if (action.type === "removeFile") {
      const id = fileTranslationId(action.path);
      active.get(jobKey(threadId, id))?.abort();
      db.removeItems(threadId, [id]);
    } else if (action.type === "cancel") {
      const job = db.get(threadId, action.messageId);
      if (!job || !db.cancel(threadId, action.messageId))
        return yield* fail("This message is no longer waiting for translation.");
      active.get(jobKey(threadId, action.messageId))?.abort();
      if (job.request !== null) {
        const claims = decodeRequest(job.request).claimedPaths ?? [];
        yield* AttachmentClaims.releaseClaimedAttachments(claims).pipe(
          Effect.provide(intakeContext),
        );
      }
      yield* settle(job, Exit.fail(fail("Message cancelled.")));
      yield* Queue.offer(outboundWake, undefined);
    } else {
      db.retry(threadId, action.id);
      yield* Queue.offer(readWake, undefined);
    }
    yield* notify(threadId);
  });

  const isClaudeThread = Effect.fn("ThreadTranslation.isClaudeThread")(
    function* (threadId: ThreadId) {
      const shell = yield* threadShell(threadId);
      return (
        shell !== null &&
        shell.lineage.relationshipToParent !== "subagent" &&
        isClaudeTranslationInstance(
          (yield* serverSettings).providerInstances,
          shell.modelSelection.instanceId,
        )
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const remote = remoteView(
    Effect.fnUntraced(
      function* (threadId, messages, items, canOperate) {
        if (!(yield* isClaudeThread(threadId))) return [];
        const { store: db, endpoint } = yield* open();
        if (!endpoint || !db.enabled(threadId)) return [];
        const visibleMessages = messages.filter((message) => message.rolloverKind === undefined);
        const ids = new Set<string>(visibleMessages.map((m) => m.id));
        const translatableItems: OrchestrationV2TurnItem[] = [];
        const missing = new Set<MessageId>();
        for (const item of items) {
          if (item.threadId !== threadId) continue;
          if (
            item.type === "proposed_plan" ||
            item.type === "user_input_request" ||
            (item.type === "dynamic_tool" &&
              item.status === "completed" &&
              htmlRenderFromToolItem(item) !== undefined)
          ) {
            translatableItems.push(item);
            if (item.type === "user_input_request") {
              ids.add(runtimeRequestAnswerTranslationId(item.requestId));
            }
          } else if (
            item.type === "assistant_message" ||
            (item.type === "user_message" && item.rolloverKind === undefined)
          ) {
            if (!ids.has(item.messageId)) missing.add(item.messageId);
            ids.add(item.messageId);
          }
        }
        if (canOperate) {
          const extra = missing.size
            ? [...(yield* threads.getMessagesById(threadId, [...missing])).values()]
            : [];
          yield* indexClaudeSources(
            db,
            threadId,
            [...visibleMessages, ...extra],
            translatableItems,
            true,
          );
          yield* Queue.offer(readWake, undefined);
        }
        const keys = [...ids, ...translatableItems.map((i) => i.id)];
        return keys.length ? db.entries(threadId, keys) : [];
      },
      Effect.orElseSucceed(() => []),
    ),
  );

  return ThreadTranslation.of({
    isClaudeThread,
    remote,
    cancelPending: Effect.fn("ThreadTranslation.cancelPending")((threadId, id) =>
      admission.withPermits(1)(
        Effect.gen(function* () {
          if (!store?.hasPending(threadId)) return;
          for (const entry of store.entries(threadId, [])) {
            if (entry.delivery === "pending" && (id === undefined || entry.id === id)) {
              yield* control({
                threadId,
                action: { type: "cancel", messageId: MessageId.make(entry.id) },
              });
            }
          }
        }),
      ),
    ),
    remoteUpdates: (threadId) =>
      Stream.unwrap(
        PubSub.subscribe(remoteChanges).pipe(
          Effect.map((subscription) =>
            Stream.concat(
              Stream.make(threadId),
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((id) => id === threadId),
                Stream.debounce("120 millis"),
              ),
            ),
          ),
        ),
      ),
    dispatch: Effect.fn("ThreadTranslation.dispatch")(function* (value, managesProviders) {
      if (
        value.type === "message.dispatch" &&
        value.guestMessageId === undefined &&
        (value.rolloverKind !== undefined ||
          ((value.idleCompaction !== undefined ||
            value.messageId.startsWith("context-guardian:")) &&
            value.text.trim() === "/compact") ||
          ((value.manualContinuationOfRunId !== undefined ||
            value.usageLimitContinuationOfRunId !== undefined) &&
            !value.text.trim()))
      )
        return;
      const result = yield* submit({ kind: "message", value, managesProviders });
      return result?.kind === "message" ? result.result : undefined;
    }),
    launch: Effect.fn("ThreadTranslation.launch")(function* (value) {
      if (!value.initialMessage) return;
      const key = sourceHash(value.commandId);
      const result = yield* submit({
        kind: "launch",
        value: {
          ...value,
          threadId: value.threadId ?? ThreadId.make(`translation-${key}`),
          initialMessage: {
            ...value.initialMessage,
            messageId: value.initialMessage.messageId ?? MessageId.make(`translation-${key}`),
          },
        },
      });
      return result?.kind === "launch" ? result.result : undefined;
    }),
    observe,
    control,
  });
});

export const layer = Layer.effect(ThreadTranslation, make);
