import {
  MessageId,
  OrchestrationV2Command,
  OrchestrationV2ThreadLaunchInput,
  ThreadTranslationError,
  isClaudeTranslationInstance,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  type RunId,
  ThreadId,
  type ThreadTranslationControl,
  type ThreadTranslationObserveInput,
  type ThreadTranslationState,
} from "@t3tools/contracts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerConfig from "../config.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Intake from "../orchestration-v2/ThreadMessageIntake.ts";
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
  TranslationRequestError,
  isTranslationRequestError,
  type TranslationEndpoint,
} from "./translate.ts";

type Message = Extract<OrchestrationV2Command, { type: "message.dispatch" | "queued-run.edit" }>;
type DispatchResult = Effect.Success<ReturnType<typeof Intake.dispatchCommand>>;
type LaunchResult = Effect.Success<ReturnType<typeof Intake.launchThread>>;

type DeliveryRequest = (
  | { readonly kind: "message"; readonly value: Message; readonly managesProviders: boolean }
  | { readonly kind: "launch"; readonly value: OrchestrationV2ThreadLaunchInput }
) & { readonly claimedPaths?: ReadonlyArray<string>; readonly targetId?: MessageId };
type DeliveryResult =
  | { readonly kind: "message"; readonly result: DispatchResult }
  | { readonly kind: "launch"; readonly result: LaunchResult };

const fail = (message: string) => new ThreadTranslationError({ message });
const jobKey = (thread: string, id: string) => JSON.stringify([thread, id]);
const encodeMemory = (memory: Awaited<ReturnType<typeof summarize>>) => JSON.stringify(memory);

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

function observeReasoning(
  db: TranslationStore,
  threadId: ThreadId,
  item: OrchestrationV2TurnItem,
  shouldTranslate: boolean,
) {
  if (
    item.type !== "reasoning" ||
    item.threadId !== threadId ||
    item.parentItemId !== null ||
    item.streaming ||
    !item.text.trim()
  )
    return;
  db.observe({
    thread: threadId,
    id: item.id,
    role: "assistant",
    original: item.text,
    at: (item.startedAt ?? item.updatedAt).epochMilliseconds,
    translate: shouldTranslate && needsReadTranslation(item.text),
  });
}

export class ThreadTranslation extends Context.Service<
  ThreadTranslation,
  {
    readonly dispatch: (
      input: Message,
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
    readonly cancelPending: (thread: ThreadId) => Effect.Effect<void, ThreadTranslationError>;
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
  if (value.type !== "message.dispatch" && value.type !== "queued-run.edit")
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

  const open = Effect.fn("ThreadTranslation.open")(function* () {
    const { translation: endpoint } = yield* serverSettings;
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

  const requestSelection = Effect.fn("ThreadTranslation.requestSelection")(function* (
    request: DeliveryRequest,
  ) {
    if (request.kind === "launch" || request.value.modelSelection)
      return request.value.modelSelection;
    const value = request.value;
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
    return (yield* threadShell(value.threadId))?.modelSelection;
  });

  const notify = (threadId: ThreadId) => PubSub.publish(changes, threadId).pipe(Effect.asVoid);

  const deliver = Effect.fn("ThreadTranslation.deliver")(
    function* (request: DeliveryRequest, text: string, original: string) {
      if (request.kind === "message") {
        const { manualComposer: _manual, ...value } = request.value;
        const result = yield* Intake.dispatchCommand(
          {
            ...value,
            text,
            ...(value.type === "message.dispatch" && value.guestMessageId !== undefined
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
      yield* launches.checkWorktreeBase(value);
      const result = yield* Intake.launchThread({
        commandId: value.commandId,
        projectId: value.projectId,
        title: value.title,
        modelSelection: value.modelSelection,
        runtimeMode: value.runtimeMode,
        interactionMode: value.interactionMode,
        workspaceStrategy: value.workspaceStrategy,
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
    const ids = records && [...records.messages, ...records.turnItems].map((item) => item.id);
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
      else if (records.value.runs.length > 0)
        yield* removeHistory(
          db,
          threadId,
          records.value.runs.map((run) => run.id),
        );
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
        request.kind === "message"
          ? { ...request, value: { ...request.value, modelSelection: selection } }
          : request;
    }
    if (job.status === "ready" && deliveryRequest !== undefined && job.text !== null) {
      if (!db.takeForDelivery(job)) return;
      yield* notify(threadId);
      const result = yield* Effect.exit(deliver(deliveryRequest, job.text, job.original));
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
    // @effect-diagnostics-next-line abortControllerInEffect:off -- A cancellation RPC can abort a job in another fiber.
    const controller = new AbortController();
    const key = jobKey(job.thread, job.id);
    active.set(key, controller);
    yield* notify(threadId);
    const result = yield* Effect.tryPromise({
      try: async (signal) => {
        if (endpoint === undefined)
          throw new TranslationRequestError({
            message: "The translation endpoint is not configured.",
          });
        const abort = AbortSignal.any([signal, controller.signal]);
        const checkpoint = db.memoryBefore(job);
        const memory = readTranslationMemory(checkpoint);
        if (job.role === "memory")
          return encodeMemory(
            await summarize(endpoint, memory, db.context(job, 24, checkpoint), abort),
          );
        return translate(
          endpoint,
          { source: job.original, role: job.role, history: db.context(job, 8), memory },
          abort,
        );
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
    const now = (yield* DateTime.now).epochMilliseconds;
    if (db.finish(job, result._tag === "Success" ? result.success : null, now)) {
      if (
        result._tag === "Success" &&
        job.role === "assistant" &&
        result.success !== job.original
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
      Effect.retry({ schedule: Schedule.spaced("1 second") }),
    ),
  );
  yield* forkParked(
    reconcileHistory().pipe(
      Effect.retry({ schedule: Schedule.spaced("1 second") }),
      Effect.andThen(
        Effect.all([work(true, outboundWake), work(false, readWake)], { concurrency: 2 }),
      ),
    ),
  );

  const prepare = Effect.fn("ThreadTranslation.prepare")(
    function* (request: DeliveryRequest) {
      const message = request.kind === "message" ? request.value : request.value.initialMessage;
      const threadId = request.value.threadId;
      if (message?.attachments === undefined || threadId === undefined) return request;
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
      return request.kind === "message"
        ? { ...request, ...claims, value: { ...request.value, ...updated } }
        : {
            ...request,
            ...claims,
            value: {
              ...request.value,
              initialMessage: { ...request.value.initialMessage!, ...updated },
            },
          };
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
    const reasoning = items.filter((item) => item.type === "reasoning");
    const runIds = [
      ...new Set(
        [...messages, ...reasoning].flatMap((source) => (source.runId ? [source.runId] : [])),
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
            isClaudeTranslationInstance(providerInstances, run.providerInstanceId),
        )
        .map((run) => run.id),
    );
    for (const message of messages) {
      if (!message.runId || !claudeRuns.has(message.runId)) continue;
      if (message.role === "user") db.verifyUser(threadId, message.id);
      else observeAssistant(db, threadId, message, shouldTranslate);
    }
    for (const item of reasoning) {
      if (item.runId && claudeRuns.has(item.runId))
        observeReasoning(db, threadId, item, shouldTranslate);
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
    const input =
      request.kind === "launch"
        ? request.value.initialMessage
        : request.value.type === "queued-run.edit"
          ? {
              text: request.value.text,
              messageId: MessageId.make(`edit:${request.value.commandId}`),
            }
          : request.value;
    const threadId = request.value.threadId;
    const commandId = request.value.commandId;
    if (!input) return;
    const selection = yield* requestSelection(request);
    if (
      !selection ||
      !isClaudeTranslationInstance((yield* serverSettings).providerInstances, selection.instanceId)
    )
      return;
    if (input.messageId === undefined || threadId === undefined)
      return yield* fail("A manual send requires a thread ID and message ID.");
    const { store: db } = yield* open();
    const prior = db.byCommand(commandId);
    let source = input.text;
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
    }
    if (
      prior !== undefined &&
      (prior.hash !== sourceHash(source) ||
        prior.thread !== threadId ||
        prior.id !== input.messageId)
    ) {
      return yield* fail("This translation command was already used for a different message.");
    }
    if (prior?.status === "cancelled") return yield* fail("Message cancelled.");
    if (prior?.delivery === "rejected")
      return yield* fail("T3 could not accept the translated message.");
    if (prior?.delivery === "sent" && prior.request !== null && prior.text !== null)
      return { replay: prior } as const;
    const shouldTranslate = source.trim().length > 0;
    const existing = waiting.get(commandId);
    if (existing !== undefined) return { deferred: existing } as const;
    if (prior === undefined) {
      if (db.get(threadId, input.messageId)?.delivery === "pending") {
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
        id: input.messageId,
        source,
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
                  entry.original === b.entries[index]?.original,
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
    if (action.type !== "cancel") {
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
        const ids = new Set(messages.map((m) => m.id));
        const reasoning: OrchestrationV2TurnItem[] = [];
        const missing = new Set<MessageId>();
        for (const item of items) {
          if (item.threadId !== threadId) continue;
          if (item.type === "reasoning") reasoning.push(item);
          else if (item.type === "assistant_message" || item.type === "user_message") {
            if (!ids.has(item.messageId)) missing.add(item.messageId);
            ids.add(item.messageId);
          }
        }
        if (canOperate) {
          const extra = missing.size
            ? [...(yield* threads.getMessagesById(threadId, [...missing])).values()]
            : [];
          yield* indexClaudeSources(db, threadId, [...messages, ...extra], reasoning, true);
          yield* Queue.offer(readWake, undefined);
        }
        const keys = [...ids, ...reasoning.map((i) => i.id)];
        return keys.length ? db.entries(threadId, keys) : [];
      },
      Effect.orElseSucceed(() => []),
    ),
  );

  return ThreadTranslation.of({
    isClaudeThread,
    remote,
    cancelPending: Effect.fn("ThreadTranslation.cancelPending")((threadId) =>
      admission.withPermits(1)(
        Effect.gen(function* () {
          if (!store?.hasPending(threadId)) return;
          for (const entry of store.entries(threadId, [])) {
            if (entry.delivery === "pending") {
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
        ((value.idleCompaction !== undefined && value.text.trim() === "/compact") ||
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
