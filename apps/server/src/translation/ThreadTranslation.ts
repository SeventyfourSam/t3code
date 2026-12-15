/**
 * Effect service for bidirectional Claude Code thread translation (outbound prompts -> EN, inbound reads/plans/HTML/files -> ZH).
 * Hooked from `server.ts`, `wsCustom.ts` (RPC + remote view), and `orchestration-v2/custom/runtimeLayerCustom.ts`.
 * Persists job queues and rolling memory in `<stateDir>/translations.sqlite3`; inherits `context-policy.json` aux failover on matching origin.
 */
import * as C from "@t3tools/contracts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId, resolveAttachmentPathById } from "../attachmentStore.ts";
import { hasContextPolicyFile, readContextPolicySync } from "../auxModel/ContextPolicy.ts";
import { ServerConfig } from "../config.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Intake from "../orchestration-v2/ThreadMessageIntake.ts";
import { ThreadRetentionService } from "../orchestration-v2/ThreadRetentionService.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { verifiedGuestSource } from "./guest.ts";
import { remoteView } from "./remoteView.ts";
import * as Tr from "./translate.ts";
import {
  readTranslationMemory,
  TranslationStore,
  type TranslationJob,
} from "./TranslationStore.ts";

const TR_TYPES = [
  "message.dispatch",
  "queued-run.edit",
  "runtime-request.respond",
  "thread.create",
  "thread.metadata.update",
] as const;
const TR_TYPE_SET = new Set<string>(TR_TYPES);
const STATE_FIELDS = ["id", "revision", "text", "original", "payload"] as const;

type TranslatableCommand = Extract<C.OrchestrationV2Command, { type: (typeof TR_TYPES)[number] }>;
type DeliveryRequest = (
  | {
      readonly kind: "message";
      readonly value: TranslatableCommand;
      readonly managesProviders: boolean;
    }
  | { readonly kind: "launch"; readonly value: C.OrchestrationV2ThreadLaunchInput }
) & { readonly claimedPaths?: ReadonlyArray<string>; readonly targetId?: C.MessageId };
type DeliveryResult =
  | {
      readonly kind: "message";
      readonly result: Effect.Success<ReturnType<typeof Intake.dispatchCommand>>;
    }
  | {
      readonly kind: "launch";
      readonly result: Effect.Success<ReturnType<typeof Intake.launchThread>>;
    };
type AnswerCtx = {
  readonly opaque: ReadonlyMap<string, ReadonlySet<string>>;
  readonly summary: string | undefined;
};
type Atts = Parameters<typeof AttachmentClaims.claimPendingAttachments>[0]["attachments"];

const [decodeLaunch, decodeCommand, encodeLaunch, encodeCommand] = [
  Schema.decodeUnknownSync(C.OrchestrationV2ThreadLaunchInput),
  Schema.decodeUnknownSync(C.OrchestrationV2Command),
  Schema.encodeSync(C.OrchestrationV2ThreadLaunchInput),
  Schema.encodeSync(C.OrchestrationV2Command),
];
const toJson = (v: unknown) => JSON.stringify(v);
const fail = (message: string) => new C.ThreadTranslationError({ message });
const mapFail = (message: string) => Effect.mapError(() => fail(message));
const jobKey = (t: string, id: string) => JSON.stringify([t, id]);
const isStrArr = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((e) => typeof e === "string");
const definedFields = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };

function normalizeAnswers(
  raw: C.ProviderUserInputAnswers,
): Record<string, C.TranslatedUserInputAnswerValue> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, C.TranslatedUserInputAnswerValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" || isStrArr(v)) out[k] = v;
    else if (v && typeof v === "object" && "answers" in v && isStrArr(v.answers))
      out[k] = v.answers;
    else return undefined;
  }
  return out;
}

const fmtAnswers = (ans: Readonly<Record<string, C.TranslatedUserInputAnswerValue>>, fb?: string) =>
  [
    ...Object.values(ans).map((v) =>
      typeof v === "string"
        ? v.trim()
        : v
            .map((e) => e.trim())
            .filter(Boolean)
            .join(", "),
    ),
    fb?.trim() ?? "",
  ]
    .filter(Boolean)
    .join("\n");

const buildQuestions = (
  qs: ReadonlyArray<C.OrchestrationV2UserInputQuestion>,
): Record<string, C.TranslatedUserInputQuestion> =>
  Object.fromEntries(
    qs.map(({ id, header, question, options }) => [
      id,
      {
        header,
        question,
        options: options.map(({ label, description }) => ({ label, description })),
      },
    ]),
  );

const fmtQuestions = (qs: Readonly<Record<string, C.TranslatedUserInputQuestion>>) =>
  Object.values(qs)
    .map((q) =>
      [
        q.header,
        q.question,
        q.options
          .map((o) =>
            o.description && o.description !== o.label
              ? `- ${o.label}: ${o.description}`
              : `- ${o.label}`,
          )
          .join("\n"),
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");

function parseUserInputCtx(item: C.OrchestrationV2TurnItem | undefined): AnswerCtx {
  if (item?.type !== "user_input_request") return { opaque: new Map(), summary: undefined };
  const opaque = new Map(
    item.questions
      .map(
        (q) =>
          [
            q.id,
            new Set(
              q.options.flatMap((o) =>
                o.value !== undefined && o.value !== o.label && !/\p{Script=Han}/u.test(o.value)
                  ? [o.value]
                  : [],
              ),
            ),
          ] as const,
      )
      .filter(([, s]) => s.size),
  );
  return { opaque, summary: fmtQuestions(buildQuestions(item.questions)) || undefined };
}

const isTranslatableItem = (i: C.OrchestrationV2TurnItem) =>
  i.type === "proposed_plan" ||
  i.type === "user_input_request" ||
  (i.type === "dynamic_tool" &&
    i.status === "completed" &&
    htmlRenderFromToolItem(i) !== undefined);

function observeTurnItem(
  db: TranslationStore,
  t: C.ThreadId,
  item: C.OrchestrationV2TurnItem,
  tr: boolean,
) {
  if (item.threadId !== t || item.parentItemId !== null) return;
  const at = (item.startedAt ?? item.updatedAt).epochMilliseconds;
  if (item.type === "proposed_plan" && !item.streaming && item.markdown.trim()) {
    db.observe(t, item.id, item.markdown, at, tr && Tr.needsReadTranslation(item.markdown));
  } else if (item.type === "user_input_request" && item.questions.length) {
    const original = buildQuestions(item.questions);
    const needs = Object.values(original).some((q) =>
      [q.header, q.question, ...q.options.flatMap((o) => [o.label, o.description])].some(
        Tr.needsReadTranslation,
      ),
    );
    db.observe(
      t,
      item.id,
      fmtQuestions(original),
      at,
      tr && needs,
      toJson({ kind: "user_input_questions", original }),
    );
  } else if (item.type === "dynamic_tool" && item.status === "completed") {
    const hr = htmlRenderFromToolItem(item);
    if (hr)
      db.observe(
        t,
        item.id,
        hr.title,
        at,
        tr,
        toJson({
          kind: "html_render",
          originalAttachmentId: hr.attachmentId,
          originalTitle: hr.title,
        }),
      );
  }
}

function decodeRequest(raw: string): DeliveryRequest {
  const e = JSON.parse(raw) as {
    kind: string;
    value: unknown;
    managesProviders?: boolean;
    claimedPaths?: ReadonlyArray<string>;
    targetId?: C.MessageId;
  };
  const claims = e.claimedPaths === undefined ? {} : { claimedPaths: e.claimedPaths };
  if (e.kind === "launch") return { kind: "launch", value: decodeLaunch(e.value), ...claims };
  const value = decodeCommand(e.value);
  if (!TR_TYPE_SET.has(value.type)) throw new Error("Invalid queued translation command");
  return {
    kind: "message",
    value: value as TranslatableCommand,
    managesProviders: e.managesProviders === true,
    ...claims,
    ...(e.targetId === undefined ? {} : { targetId: e.targetId }),
  };
}
const encodeRequest = (r: DeliveryRequest) =>
  toJson({ ...r, value: r.kind === "message" ? encodeCommand(r.value) : encodeLaunch(r.value) });
const sameOrigin = (a: string, b: string) => {
  const ua = URL.parse(a);
  return ua !== null && ua.origin === URL.parse(b)?.origin;
};
async function mapSeq<T, R>(xs: ReadonlyArray<T>, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const x of xs) out.push(await fn(x));
  return out;
}
const mapWorkError = (c: unknown) =>
  Tr.isTranslationRequestError(c)
    ? c.message
    : c instanceof SyntaxError
      ? "Invalid JSON in the translation response."
      : c instanceof DOMException && c.name === "TimeoutError"
        ? "The translation request timed out."
        : "The translation request could not be completed.";

async function runTranslationWork(
  db: TranslationStore,
  job: TranslationJob,
  ep: Tr.TranslationEndpoint | undefined,
  abort: AbortSignal,
  s: ReturnType<typeof C.parseThreadTranslationPayload>,
  ansCtx: AnswerCtx | undefined,
  htmlSrc: string | undefined,
): Promise<{ readonly text: string; readonly payload?: string; readonly translatedHtml?: string }> {
  if (!ep)
    throw new Tr.TranslationRequestError({
      message: "The translation endpoint is not configured.",
    });
  const cp = db.memoryBefore(job);
  const memory = readTranslationMemory(cp);
  if (job.role === "memory")
    return { text: toJson(await Tr.summarize(ep, memory, db.context(job, 24, cp), abort)) };
  const history = db.context(job, 8);
  const tr = (source: string, role: "assistant" | "user" = "assistant", h = history, m = memory) =>
    Tr.translate(ep, { source, role, history: h, memory: m }, abort);
  const readTr = (src: string) => (Tr.needsReadTranslation(src) ? tr(src) : Promise.resolve(src));

  if (job.role === "user" && s?.kind === "user_input_answers") {
    const hist =
      ansCtx?.summary && history.at(-1)?.original !== ansCtx.summary
        ? [...history, { role: "assistant" as const, original: ansCtx.summary }]
        : history;
    const uTr = (src: string, o?: ReadonlySet<string>) =>
      !src.trim() || o?.has(src) ? Promise.resolve(src) : tr(src, "user", hist);
    const translated: Record<string, C.TranslatedUserInputAnswerValue> = {};
    for (const [qId, val] of Object.entries(s.original)) {
      const o = ansCtx?.opaque.get(qId);
      translated[qId] =
        typeof val === "string" ? await uTr(val, o) : await mapSeq(val, (e) => uTr(e, o));
    }
    const fbTr = s.feedbackOriginal === undefined ? undefined : await uTr(s.feedbackOriginal);
    return {
      text: fmtAnswers(translated, fbTr),
      payload: toJson({
        kind: "user_input_answers",
        original: s.original,
        translated,
        ...(s.feedbackOriginal === undefined
          ? {}
          : { feedbackOriginal: s.feedbackOriginal, feedbackTranslated: fbTr }),
      }),
    };
  }
  if (job.role === "assistant" && s?.kind === "user_input_questions") {
    const translated: Record<string, C.TranslatedUserInputQuestion> = {};
    for (const [qId, q] of Object.entries(s.original))
      translated[qId] = {
        header: await readTr(q.header),
        question: await readTr(q.question),
        options: await mapSeq(q.options, async (o) => {
          const label = await readTr(o.label);
          return {
            label,
            description: o.description === o.label ? label : await readTr(o.description),
          };
        }),
      };
    return {
      text: fmtQuestions(translated),
      payload: toJson({ kind: "user_input_questions", original: s.original, translated }),
    };
  }
  if (job.role === "assistant" && s?.kind === "html_render") {
    if (htmlSrc === undefined)
      throw new Tr.TranslationRequestError({
        message: "The HTML render attachment could not be read.",
      });
    const translatedHtml = await Tr.translateHtml(ep, htmlSrc, abort);
    return {
      text: await readTr(s.originalTitle),
      ...(translatedHtml !== htmlSrc ? { translatedHtml } : {}),
    };
  }
  if (job.id.startsWith("file:"))
    return {
      text: /\.svg$/i.test(job.id)
        ? await Tr.translateSvg(ep, job.original, abort)
        : /\.html?$/i.test(job.id)
          ? await Tr.translateHtml(ep, job.original, abort)
          : await tr(job.original, "assistant", [], readTranslationMemory(undefined)),
    };
  return { text: await tr(job.original, job.role) };
}

function buildDeliveredCommand(
  v: TranslatableCommand,
  text: string,
  original: string,
  rawPayload: string | null,
): C.OrchestrationV2Command | string {
  if (v.type === "runtime-request.respond") {
    const p = C.parseThreadTranslationPayload(rawPayload);
    if (v.answers === undefined)
      return { ...v, ...(v.feedback === undefined ? {} : { feedback: text }) };
    if (p?.kind !== "user_input_answers" || p.translated === undefined)
      return "Missing translated answers for runtime request.";
    return {
      ...v,
      answers: p.translated,
      ...(p.feedbackTranslated === undefined ? {} : { feedback: p.feedbackTranslated }),
    };
  }
  if (v.type === "thread.create")
    return { ...v, ...(v.initialMessage ? { initialMessage: { ...v.initialMessage, text } } : {}) };
  if (v.type === "thread.metadata.update")
    return { ...v, ...(v.continuation ? { continuation: { ...v.continuation, text } } : {}) };
  const { manualComposer: _m, ...msg } = v;
  return {
    ...msg,
    text,
    ...(msg.type === "message.dispatch" && msg.guestMessageId !== undefined
      ? verifiedGuestSource(original)
      : {}),
  };
}

function outboundTarget(req: DeliveryRequest, opaque?: ReadonlyMap<string, ReadonlySet<string>>) {
  const simple =
    req.kind === "launch"
      ? req.value.initialMessage
        ? ([req.value.initialMessage.messageId, req.value.initialMessage.text] as const)
        : undefined
      : req.value.type === "thread.create"
        ? req.value.initialMessage
          ? ([req.value.initialMessage.messageId, req.value.initialMessage.text] as const)
          : undefined
        : req.value.type === "thread.metadata.update"
          ? req.value.continuation &&
            ([req.value.continuation.messageId, req.value.continuation.text] as const)
          : req.value.type === "queued-run.edit"
            ? ([C.MessageId.make(`edit:${req.value.commandId}`), req.value.text] as const)
            : req.value.type === "message.dispatch"
              ? ([req.value.messageId, req.value.text] as const)
              : undefined;
  if (simple)
    return {
      messageId: simple[0],
      source: simple[1],
      expectedHash: undefined as string | undefined,
      shouldTranslate: simple[1].trim().length > 0,
      initialPayload: null as string | null,
    };
  if (req.kind !== "message" || req.value.type !== "runtime-request.respond") return;
  const v = req.value;
  const hasFb = Boolean(v.feedback?.trim());
  if (v.answers !== undefined) {
    const norm = normalizeAnswers(v.answers);
    if (!norm) return;
    const tr =
      hasFb ||
      Object.entries(norm).some(([qId, val]) =>
        (typeof val === "string" ? [val] : val).some((e) => e.trim() && !opaque?.get(qId)?.has(e)),
      );
    const fb = v.feedback;
    return {
      messageId: C.runtimeRequestAnswerTranslationId(v.requestId),
      source: fmtAnswers(norm, fb),
      expectedHash: Tr.sourceHash(
        toJson({ answers: norm, ...(fb === undefined ? {} : { feedback: fb }) }),
      ),
      shouldTranslate: tr,
      initialPayload: toJson({
        kind: "user_input_answers",
        original: norm,
        ...(tr ? {} : { translated: norm }),
        ...(fb === undefined
          ? {}
          : { feedbackOriginal: fb, ...(tr ? {} : { feedbackTranslated: fb }) }),
      }),
    };
  }
  if (hasFb)
    return {
      messageId: C.approvalFeedbackTranslationId(v.requestId),
      source: v.feedback!,
      expectedHash: undefined as string | undefined,
      shouldTranslate: true,
      initialPayload: null as string | null,
    };
}

const isClaudeShell = (
  sh: Effect.Success<ReturnType<ThreadManagementService["Service"]["getThreadShell"]>>,
  insts: Parameters<typeof C.isClaudeTranslationInstance>[0],
) =>
  sh !== null &&
  sh.lineage.relationshipToParent !== "subagent" &&
  C.isClaudeTranslationInstance(insts, sh.modelSelection.instanceId);

const sameState = (a: C.ThreadTranslationState, b: C.ThreadTranslationState) =>
  a.available === b.available &&
  a.enabled === b.enabled &&
  a.entries.length === b.entries.length &&
  a.entries.every((e, i) => STATE_FIELDS.every((k) => e[k] === b.entries[i]?.[k]));

// Bypass translation for synthetic internal sends (rollovers, `/compact`, empty continuations), never guest messages.
const shouldSkipDispatch = (v: TranslatableCommand) =>
  v.type === "message.dispatch" &&
  v.guestMessageId === undefined &&
  (v.rolloverKind !== undefined ||
    ((v.idleCompaction !== undefined || v.messageId.startsWith("context-guardian:")) &&
      v.text.trim() === "/compact") ||
    ((v.manualContinuationOfRunId !== undefined || v.usageLimitContinuationOfRunId !== undefined) &&
      !v.text.trim()));

const make = Effect.gen(function* () {
  const [config, fs, paths, settings, threads, launches] = [
    yield* ServerConfig,
    yield* FileSystem.FileSystem,
    yield* Path.Path,
    yield* ServerSettingsService,
    yield* ThreadManagementService,
    yield* ThreadLaunchService,
  ];
  const provideIntake = Effect.provide(
    yield* Effect.context<
      | FileSystem.FileSystem
      | ServerConfig
      | ServerSettingsService
      | DocumentText
      | ThreadLaunchService
      | ThreadManagementService
    >(),
  );
  const nowMs = Effect.map(DateTime.now, (d) => d.epochMilliseconds);
  const serverSettings = settings.getSettings.pipe(mapFail("Could not read translation settings."));
  const dbPath = paths.join(config.stateDir, "translations.sqlite3");
  let store: TranslationStore | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => store?.close()));

  const [changes, remoteChanges] = [
    yield* PubSub.sliding<C.ThreadId>(100),
    yield* PubSub.sliding<C.ThreadId>(100),
  ];
  const [outboundWake, readWake] = [yield* Queue.sliding<void>(1), yield* Queue.sliding<void>(1)];
  const admission = yield* Semaphore.make(1);
  const waiting = new Map<string, Deferred.Deferred<DeliveryResult, C.ThreadTranslationError>>();
  const active = new Map<string, AbortController>();

  const notify = (t: C.ThreadId) => PubSub.publish(changes, t).pipe(Effect.asVoid);
  const notifyBoth = (t: C.ThreadId) =>
    notify(t).pipe(Effect.andThen(PubSub.publish(remoteChanges, t)));
  const wake = (q: Queue.Queue<void>) => Queue.offer(q, undefined);
  const releaseClaims = (raw: string | null) =>
    raw === null
      ? Effect.void
      : AttachmentClaims.releaseClaimedAttachments(decodeRequest(raw).claimedPaths ?? []).pipe(
          provideIntake,
        );
  const threadShell = (t: C.ThreadId) =>
    threads.getThreadShell(t).pipe(mapFail("Could not read the thread provider."));
  const isClaudeInst = (id: string | undefined) =>
    id === undefined
      ? Effect.succeed(false)
      : Effect.map(serverSettings, (s) =>
          C.isClaudeTranslationInstance(s.providerInstances, id as never),
        );
  const settle = (
    job: Pick<TranslationJob, "command">,
    res: Exit.Exit<DeliveryResult, C.ThreadTranslationError>,
  ) => {
    const d = job.command === null ? undefined : waiting.get(job.command);
    if (!d) return Effect.void;
    waiting.delete(job.command!);
    return Deferred.done(d, res).pipe(Effect.asVoid);
  };

  const open = Effect.fnUntraced(function* () {
    const { translation: cfg } = yield* serverSettings;
    let endpoint: Tr.TranslationEndpoint | undefined = cfg;
    // Only inherit `context-policy.json` aux model failover/key when origins match, preventing credential leakage elsewhere.
    if (cfg && hasContextPolicyFile(config.stateDir)) {
      const aux = readContextPolicySync(config.stateDir).auxModel;
      if (sameOrigin(cfg.endpoint, aux.endpoint))
        endpoint = {
          ...cfg,
          models: aux.profiles.translation,
          ...(cfg.apiKeyEnv === undefined ? { apiKey: aux.apiKey } : {}),
          retryDelayMs: aux.retryDelayMs,
          thinkingModels: aux.thinkingModels,
          stateDir: config.stateDir,
        };
    }
    const db = yield* Effect.try({
      try: () => (store ??= new TranslationStore(dbPath)),
      catch: () => fail("Could not open the translation database."),
    });
    return { store: db, endpoint };
  });

  const readUserInputCtx = Effect.fnUntraced(function* (t: C.ThreadId, reqId: C.RuntimeRequestId) {
    const rec = yield* threads
      .getThreadRecords(t, ["turnItems"], { turnItemTypes: ["user_input_request"] })
      .pipe(Effect.option);
    return parseUserInputCtx(
      rec._tag === "Some"
        ? rec.value.turnItems.findLast(
            (c) => c.type === "user_input_request" && c.requestId === reqId,
          )
        : undefined,
    );
  });

  const requestSelection = Effect.fnUntraced(function* (req: DeliveryRequest) {
    if (req.kind === "launch") return req.value.modelSelection;
    const v = req.value;
    if (v.type === "thread.create") return v.modelSelection;
    if ((v.type === "message.dispatch" || v.type === "queued-run.edit") && v.modelSelection)
      return v.modelSelection;
    if (v.type === "queued-run.edit") {
      const run = (yield* threads
        .getThreadRecords(v.threadId, ["runs"], { runIds: [v.runId] })
        .pipe(mapFail("Could not read the queued run."))).runs.find((c) => c.id === v.runId);
      if (run) {
        const msgs = yield* threads
          .getMessagesById(v.threadId, [run.userMessageId])
          .pipe(mapFail("Could not read the queued message."));
        if (!msgs.get(run.userMessageId)?.followsThreadSelection) return run.modelSelection;
      }
    }
    if (v.type === "runtime-request.respond") {
      const rec = yield* threads
        .getThreadRecords(v.threadId, ["runtimeRequests", "nodes", "runs"])
        .pipe(Effect.option);
      if (rec._tag === "Some") {
        const r = rec.value.runtimeRequests.find((i) => i.id === v.requestId);
        const n = r && rec.value.nodes.find((c) => c.id === r.nodeId);
        const run = n?.runId != null ? rec.value.runs.find((c) => c.id === n.runId) : undefined;
        if (run) return run.modelSelection;
      }
    }
    return (yield* threadShell(v.threadId))?.modelSelection;
  });

  const deliver = Effect.fn("ThreadTranslation.deliver")(
    function* (
      req: DeliveryRequest,
      text: string,
      original: string,
      rawPayload: string | null = null,
    ) {
      if (req.kind === "message") {
        const nextCmd = buildDeliveredCommand(req.value, text, original, rawPayload);
        if (typeof nextCmd === "string") return yield* fail(nextCmd);
        return {
          kind: "message",
          result: yield* Intake.dispatchCommand(nextCmd, {
            managesProviders: req.managesProviders,
          }).pipe(provideIntake),
        } as const;
      }
      const { manualComposer: _m, initialMessage, ...rest } = req.value;
      const ws = yield* launches.resolveClientWorkspaceStrategy(req.value);
      yield* launches.checkWorktreeBase({
        commandId: rest.commandId,
        projectId: rest.projectId,
        workspaceStrategy: ws,
      });
      const result = yield* Intake.launchThread({
        ...definedFields(rest),
        workspaceStrategy: ws,
        ...(initialMessage ? { initialMessage: { ...definedFields(initialMessage), text } } : {}),
        createdBy: "user",
        creationSource: rest.creationSource ?? "web",
      }).pipe(provideIntake);
      return { kind: "launch", result } as const;
    },
    Effect.mapError((e) => fail(e.message)),
  );

  const removeHistory = Effect.fnUntraced(function* (
    db: TranslationStore,
    t: C.ThreadId,
    runIds?: ReadonlyArray<C.RunId>,
  ) {
    const rec =
      runIds &&
      (yield* threads.getThreadRecords(t, ["messages", "turnItems"], {
        messageRunIds: runIds,
        turnItemRunIds: runIds,
      }));
    const ids = rec && [
      ...rec.messages.map((m) => m.id),
      ...rec.turnItems.flatMap((i) => [
        i.id,
        ...(i.type === "user_input_request"
          ? [C.runtimeRequestAnswerTranslationId(i.requestId)]
          : i.type === "approval_request"
            ? [C.approvalFeedbackTranslationId(i.requestId)]
            : []),
      ]),
    ];
    for (const job of db.removeHistory(t, ids)) {
      active.get(jobKey(t, job.id))?.abort();
      if (job.delivery === "pending") yield* releaseClaims(job.request);
      yield* settle(job, Exit.fail(fail("The conversation history was removed.")));
    }
    yield* notifyBoth(t);
  });

  const removePruned = (db: TranslationStore, t: C.ThreadId, itemIds: ReadonlyArray<string>) => {
    const removed = db.removeItems(t, itemIds);
    if (!removed.length) return Effect.void;
    for (const job of removed) active.get(jobKey(t, job.id))?.abort();
    return notifyBoth(t);
  };

  const reconcileHistory = Effect.fnUntraced(function* () {
    const { store: db } = yield* open();
    for (const key of db.threadIds()) {
      const t = C.ThreadId.make(key);
      const rec = yield* threads
        .getThreadRecords(t, ["runs"], { runStatuses: ["rolled_back"] })
        .pipe(Effect.option);
      if (rec._tag === "None") continue;
      if (rec.value.thread.deletedAt !== null) {
        yield* removeHistory(db, t);
        continue;
      }
      if (rec.value.runs.length)
        yield* removeHistory(
          db,
          t,
          rec.value.runs.map((r) => r.id),
        );
      const readIds = db.readIds(t);
      if (!readIds.length) continue;
      const live = yield* threads
        .getThreadRecords(t, ["messages", "turnItems"], {})
        .pipe(Effect.option);
      if (live._tag === "Some") {
        const liveIds = new Set<string>(
          [...live.value.messages, ...live.value.turnItems].map((x) => x.id),
        );
        const orphans = readIds.filter((id) => !liveIds.has(id));
        if (orphans.length) yield* removePruned(db, t, orphans);
      }
    }
  });

  const processJob = Effect.fn("ThreadTranslation.processJob")(function* (
    db: TranslationStore,
    job: TranslationJob,
    ep: Tr.TranslationEndpoint | undefined,
  ) {
    const t = job.thread as C.ThreadId;
    let deliveryReq: DeliveryRequest | undefined;
    // Re-check provider before translating/delivering; cancel and release claimed attachments if the thread left Claude.
    if (job.request !== null) {
      const req = decodeRequest(job.request);
      const sel = yield* requestSelection(req);
      if (!(yield* isClaudeInst(sel?.instanceId))) {
        if (db.cancel(t, job.id)) {
          yield* releaseClaims(job.request);
          yield* settle(job, Exit.fail(fail("Message cancelled because its provider changed.")));
          yield* notify(t);
        }
        return;
      }
      if (!job.claude_scope) db.verifyUser(t, job.id);
      deliveryReq =
        req.kind === "message" &&
        (req.value.type === "message.dispatch" || req.value.type === "queued-run.edit")
          ? { ...req, value: { ...req.value, modelSelection: sel! } }
          : req;
    }
    if (job.status === "ready" && deliveryReq && job.text !== null) {
      if (!db.takeForDelivery(job)) return;
      yield* notify(t);
      const res = yield* Effect.exit(deliver(deliveryReq, job.text, job.original, job.payload));
      // Leave row in `dispatching` on pure interruption so startup recovery retries delivery instead of rejecting it.
      if (Exit.isFailure(res) && Cause.hasInterruptsOnly(res.cause)) return;
      db.settleDelivery(job, Exit.isSuccess(res));
      if (Exit.isSuccess(res)) {
        db.checkpoint(t);
        yield* wake(readWake);
      }
      yield* settle(job, res);
      return yield* notify(t);
    }
    if (!db.setWorking(job)) return;
    const ansCtx =
      deliveryReq?.kind === "message" &&
      deliveryReq.value.type === "runtime-request.respond" &&
      deliveryReq.value.answers !== undefined
        ? yield* readUserInputCtx(t, deliveryReq.value.requestId)
        : undefined;
    const s = C.parseThreadTranslationPayload(job.payload);
    const htmlPath =
      job.role === "assistant" && s?.kind === "html_render"
        ? resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: s.originalAttachmentId,
          })
        : undefined;
    const htmlSrc = htmlPath
      ? yield* fs.readFileString(htmlPath).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- A cancellation RPC can abort a job in another fiber.
    const ctrl = new AbortController();
    const key = jobKey(job.thread, job.id);
    active.set(key, ctrl);
    yield* notify(t);

    const res = yield* Effect.tryPromise({
      try: (sig) =>
        runTranslationWork(db, job, ep, AbortSignal.any([sig, ctrl.signal]), s, ansCtx, htmlSrc),
      catch: mapWorkError,
    }).pipe(Effect.result, Effect.ensuring(Effect.sync(() => active.delete(key))));

    let [fText, fPayload] =
      res._tag === "Success"
        ? [res.success.text as string | null, res.success.payload]
        : [null, undefined];
    if (res._tag === "Success" && s?.kind === "html_render") {
      let trId: string | undefined;
      if (res.success.translatedHtml !== undefined) {
        const id = createAttachmentId(t, "html");
        const target =
          id &&
          resolveAttachmentRelativePath({
            attachmentsDir: config.attachmentsDir,
            relativePath: `${id}.html`,
          });
        if (
          id &&
          target &&
          (yield* fs.writeFileString(target, res.success.translatedHtml).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ))
        )
          trId = id;
        else [fText, fPayload] = [null, undefined];
      }
      if (fText !== null)
        fPayload = toJson({
          kind: "html_render",
          originalAttachmentId: s.originalAttachmentId,
          originalTitle: s.originalTitle,
          ...(trId ? { translatedAttachmentId: trId } : {}),
          translatedTitle: res.success.text,
        });
    }
    if (db.finish(job, fText, yield* nowMs, fPayload)) {
      if (
        fText !== null &&
        job.role === "assistant" &&
        (fText !== job.original || fPayload !== undefined)
      )
        yield* PubSub.publish(remoteChanges, t);
      if (res._tag === "Failure" && job.attempts === 0)
        yield* Effect.logWarning("Translation failed and will retry.", {
          threadId: t,
          entryId: job.id,
          role: job.role,
          reason: res.failure,
        });
      yield* notify(t);
    }
  });

  // Runs two independent workers (outbound user sends vs. inbound read/memory jobs), sleeping until the next `retry_at` or wake signal.
  const work = (outbound: boolean, q: Queue.Queue<void>) =>
    Effect.forever(
      Effect.gen(function* () {
        const [cur, now] = [yield* open(), yield* nowMs];
        const job = cur.store.next(outbound);
        if (!job) yield* Queue.take(q);
        else if (job.retry_at > now)
          yield* Queue.take(q).pipe(
            Effect.timeoutOrElse({ duration: job.retry_at - now, orElse: () => Effect.void }),
          );
        else yield* processJob(cur.store, job, cur.endpoint);
      }).pipe(Effect.catch(() => Effect.sleep("1 second"))),
    );

  const watch = <A, E, E2>(
    s: Stream.Stream<A, E>,
    label: string,
    fn: (e: A) => Effect.Effect<void, E2>,
  ) =>
    forkParked(
      s.pipe(
        Stream.runForEach(fn),
        Effect.tapError((cause) => Effect.logWarning(label, { cause })),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- Background watcher stays alive for the server lifetime.
        Effect.retry({ schedule: Schedule.spaced("1 second") }),
      ),
    );

  yield* watch(threads.streamDomainEvents, "Translation history subscription failed", (ev) =>
    !store
      ? Effect.void
      : ev.type === "thread.deleted"
        ? removeHistory(store, ev.threadId)
        : ev.type === "run.updated" && ev.payload.status === "rolled_back"
          ? removeHistory(store, ev.threadId, [ev.payload.id])
          : Effect.void,
  );
  const retention = yield* Effect.serviceOption(ThreadRetentionService);
  if (Option.isSome(retention))
    yield* watch(
      retention.value.streamPrunedItems,
      "Translation pruned-item subscription failed",
      (ev) =>
        !store || !ev.itemIds.length ? Effect.void : removePruned(store, ev.threadId, ev.itemIds),
    );
  yield* forkParked(
    reconcileHistory().pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- Background history reconciliation retries until SQLite/state is ready.
      Effect.retry({ schedule: Schedule.spaced("1 second") }),
      Effect.andThen(
        Effect.all([work(true, outboundWake), work(false, readWake)], { concurrency: 2 }),
      ),
    ),
  );

  const prepare = Effect.fnUntraced(
    function* (req: DeliveryRequest) {
      const threadId = req.value.threadId;
      if (threadId === undefined) return req;
      const claimOne = (attachments: Atts) =>
        AttachmentClaims.claimPendingAttachments({ threadId, attachments }).pipe(provideIntake);
      if (
        req.kind === "message" &&
        req.value.type === "runtime-request.respond" &&
        req.value.attachmentsByQuestionId
      ) {
        const inc = req.value.attachmentsByQuestionId;
        yield* AttachmentClaims.validateAttachmentLimits(Object.values(inc).flat());
        const claimedPaths: string[] = [];
        const claimedMap: Record<string, unknown> = {};
        yield* Effect.forEach(Object.entries(inc), ([qId, atts]) =>
          claimOne(atts).pipe(
            Effect.tap((c) =>
              Effect.sync(() => {
                claimedPaths.push(...c.claimedPaths);
                claimedMap[qId] = c.attachments;
              }),
            ),
          ),
        ).pipe(
          Effect.onError(() =>
            AttachmentClaims.releaseClaimedAttachments(claimedPaths).pipe(provideIntake),
          ),
        );
        return {
          ...req,
          ...(claimedPaths.length ? { claimedPaths } : {}),
          value: { ...req.value, attachmentsByQuestionId: claimedMap as C.UserInputAttachments },
        };
      }
      const target =
        req.kind === "launch" || req.value.type === "thread.create"
          ? "initialMessage" in req.value
            ? req.value.initialMessage
            : undefined
          : req.value.type === "message.dispatch" || req.value.type === "queued-run.edit"
            ? req.value
            : undefined;
      if (!target?.attachments) return req;
      const c = yield* claimOne(target.attachments);
      const context = remapComposerContextAttachments(
        target.context,
        target.attachments,
        c.attachments,
      );
      const patch = { attachments: c.attachments, ...(context === undefined ? {} : { context }) };
      const claims = c.claimedPaths.length ? { claimedPaths: c.claimedPaths } : {};
      return (
        target === req.value
          ? { ...req, ...claims, value: { ...req.value, ...patch } }
          : { ...req, ...claims, value: { ...req.value, initialMessage: { ...target, ...patch } } }
      ) as DeliveryRequest;
    },
    Effect.mapError((e) => fail(e.message)),
  );

  const indexClaudeSources = Effect.fnUntraced(function* (
    db: TranslationStore,
    t: C.ThreadId,
    messages: ReadonlyArray<C.OrchestrationV2ConversationMessage>,
    items: ReadonlyArray<C.OrchestrationV2TurnItem>,
    tr: boolean,
  ) {
    const trItems = items.filter(isTranslatableItem);
    const runIds = [
      ...new Set([...messages, ...trItems].flatMap((s) => (s.runId ? [s.runId] : []))),
    ];
    if (!runIds.length) return;
    const { providerInstances } = yield* serverSettings;
    const rec = yield* threads
      .getThreadRecords(t, ["runs"], { runIds })
      .pipe(mapFail("Could not read the message providers."));
    if (rec.thread.deletedAt != null) return;
    const claudeRuns = new Set(
      rec.runs.flatMap((r) =>
        r.status !== "rolled_back" &&
        r.rolloverKind === undefined &&
        C.isClaudeTranslationInstance(providerInstances, r.providerInstanceId)
          ? [r.id]
          : [],
      ),
    );
    for (const m of messages) {
      if (!m.runId || !claudeRuns.has(m.runId) || m.rolloverKind !== undefined) continue;
      if (m.role === "user") db.verifyUser(t, m.id);
      else if (m.role === "assistant" && !m.streaming && !m.notification && m.text.trim())
        db.observe(
          t,
          m.id,
          m.text,
          m.createdAt.epochMilliseconds,
          tr && Tr.needsReadTranslation(m.text),
        );
    }
    for (const item of trItems)
      if (item.runId && claudeRuns.has(item.runId)) observeTurnItem(db, t, item, tr);
  });

  const admit = Effect.fnUntraced(function* (req: DeliveryRequest) {
    const { threadId: t, commandId: cmdId } = req.value;
    if (!(yield* isClaudeInst((yield* requestSelection(req))?.instanceId))) return;
    const opaque =
      req.kind === "message" &&
      req.value.type === "runtime-request.respond" &&
      req.value.answers !== undefined
        ? (yield* readUserInputCtx(req.value.threadId, req.value.requestId)).opaque
        : undefined;
    const target = outboundTarget(req, opaque);
    if (!target) return;
    const mId = target.messageId;
    if (mId === undefined || t === undefined)
      return yield* fail("A manual send requires a thread ID and message ID.");

    const { store: db } = yield* open();
    const prior = db.byCommand(cmdId);
    // Re-read pending guest text from authoritative thread state rather than trusting client-supplied dispatch text.
    if (
      req.kind === "message" &&
      req.value.type === "message.dispatch" &&
      req.value.guestMessageId !== undefined
    ) {
      const gId = req.value.guestMessageId;
      const prev = prior?.request ? decodeRequest(prior.request) : undefined;
      if (
        prev?.kind === "message" &&
        prev.value.type === "message.dispatch" &&
        prev.value.guestMessageId === gId
      ) {
        target.source = prior!.original;
      } else {
        const { projection } = yield* threads
          .getThreadSnapshotWindow(t, { rowLimit: 1 })
          .pipe(mapFail("Could not read the guest message."));
        const guest = projection.thread.guestShare?.messages.find(
          (m) => m.id === gId && m.status === "pending",
        );
        if (!guest || prior) return yield* fail("This guest message is no longer pending.");
        target.source = guest.text;
      }
      target.shouldTranslate = target.source.trim().length > 0;
    }
    const { source: src, shouldTranslate: tr, initialPayload: pay } = target;
    const hash = target.expectedHash ?? Tr.sourceHash(src);
    if (prior && (prior.hash !== hash || prior.thread !== t || prior.id !== mId))
      return yield* fail("This translation command was already used for a different message.");
    if (prior?.status === "cancelled") return yield* fail("Message cancelled.");
    if (prior?.delivery === "rejected")
      return yield* fail("T3 could not accept the translated message.");
    if (prior?.delivery === "sent" && prior.request !== null && prior.text !== null)
      return { replay: prior } as const;
    const existing = waiting.get(cmdId);
    if (existing) return { deferred: existing } as const;
    if (!prior) {
      if (db.get(t, mId)?.delivery === "pending")
        return yield* fail("This message already has a pending translation.");
      const edit =
        req.kind === "message" && req.value.type === "queued-run.edit" ? req.value : undefined;
      const targetId =
        edit &&
        (yield* threads
          .getThreadRecords(t, ["runs"], { runIds: [edit.runId] })
          .pipe(mapFail("Could not read the queued message."))).runs.find(
          (r) => r.id === edit.runId && r.status === "queued",
        )?.userMessageId;
      if (edit && targetId === undefined) return yield* fail("This message is no longer queued.");
      const prepared = yield* prepare({ ...req, ...(targetId === undefined ? {} : { targetId }) });
      if (tr) {
        const snap = yield* threads
          .getThreadSnapshotWindow(t, { rowLimit: 36 })
          .pipe(Effect.option);
        if (
          snap._tag === "Some" &&
          snap.value.projection.thread.lineage.relationshipToParent !== "subagent"
        )
          yield* indexClaudeSources(
            db,
            t,
            snap.value.projection.messages,
            snap.value.projection.turnItems,
            false,
          );
      }
      if (
        db.enqueue(t, mId, src, cmdId, encodeRequest(prepared), tr, yield* nowMs, hash, pay)
          .command !== cmdId
      )
        return yield* fail("This message already has a translation.");
    }
    const deferred = yield* Deferred.make<DeliveryResult, C.ThreadTranslationError>();
    waiting.set(cmdId, deferred);
    yield* notify(t);
    yield* wake(outboundWake);
    return { deferred } as const;
  });

  // Serialized by `admission` semaphore so concurrent retries/duplicate commands coalesce on one job and Deferred.
  const submit = Effect.fnUntraced(function* (req: DeliveryRequest) {
    const res = yield* admission.withPermits(1)(admit(req));
    if (!res) return;
    return "replay" in res
      ? yield* deliver(
          decodeRequest(res.replay.request!),
          res.replay.text!,
          res.replay.original,
          res.replay.payload,
        )
      : yield* Deferred.await(res.deferred);
  });

  const isClaudeThread = Effect.fn("ThreadTranslation.isClaudeThread")(
    function* (t: C.ThreadId) {
      return isClaudeShell(yield* threadShell(t), (yield* serverSettings).providerInstances);
    },
    Effect.orElseSucceed(() => false),
  );

  const observe = (input: C.ThreadTranslationObserveInput, canOperate: boolean) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const [{ store: db }, sub] = [yield* open(), yield* PubSub.subscribe(changes)];
        const [t, ids] = [input.threadId, [...input.messageIds, ...input.itemIds]];
        let indexed = false;
        const snapshot = Effect.gen(function* () {
          const cur = yield* serverSettings;
          if (ids.length && ids.every((id) => id.startsWith("file:"))) {
            const avail = cur.translation !== undefined;
            return { available: avail, enabled: avail, entries: db.entries(t, ids) };
          }
          const claude = isClaudeShell(yield* threadShell(t), cur.providerInstances);
          const available = claude && cur.translation !== undefined;
          if (!claude && (ids.length || !db.hasPending(t)))
            return { available: false, enabled: false, entries: [] };
          const enabled = available && db.enabled(t);
          if (canOperate && enabled && !indexed && ids.length) {
            indexed = true;
            const msgs = yield* threads.getMessagesById(t, input.messageIds).pipe(Effect.option);
            const items = (yield* Effect.forEach(input.itemIds, (itemId) =>
              threads.getTurnItem({ threadId: t, itemId }).pipe(Effect.option),
            )).flatMap((r) => (r._tag === "Some" && r.value.item ? [r.value.item] : []));
            yield* indexClaudeSources(
              db,
              t,
              msgs._tag === "Some" ? [...msgs.value.values()] : [],
              items,
              true,
            );
            db.checkpoint(t);
            yield* notify(t);
            yield* wake(readWake);
          } else if (!enabled) indexed = false;
          return { available, enabled, entries: db.entries(t, ids) };
        });
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(sub).pipe(
            Stream.filter((id) => id === t),
            Stream.mapEffect(() => snapshot),
          ),
        ).pipe(Stream.changesWith(sameState));
      }),
    );

  const control = Effect.fn("ThreadTranslation.control")(function* ({
    threadId: t,
    action: a,
  }: C.ThreadTranslationControl) {
    const { store: db, endpoint } = yield* open();
    if (!["cancel", "translateFile", "removeFile"].includes(a.type)) {
      const sh = yield* threadShell(t);
      if (!sh || !(yield* isClaudeInst(sh.modelSelection.instanceId)))
        return yield* fail("Conversation translation is available only for Claude Code.");
    }
    if ((a.type === "setEnabled" || a.type === "translateFile") && !endpoint)
      return yield* fail("The translation endpoint is not configured.");
    if (a.type === "setEnabled") {
      db.setEnabled(t, a.enabled);
      yield* PubSub.publish(remoteChanges, t);
      yield* wake(readWake);
    } else if (a.type === "translateFile") {
      const id = C.fileTranslationId(a.path);
      db.observe(t, id, a.content, yield* nowMs, true);
      if (db.get(t, id)?.status === "failed") db.retry(t, id);
      yield* wake(readWake);
    } else if (a.type === "removeFile") {
      const id = C.fileTranslationId(a.path);
      active.get(jobKey(t, id))?.abort();
      db.removeItems(t, [id]);
    } else if (a.type === "cancel") {
      const job = db.get(t, a.messageId);
      if (!job || !db.cancel(t, a.messageId))
        return yield* fail("This message is no longer waiting for translation.");
      active.get(jobKey(t, a.messageId))?.abort();
      yield* releaseClaims(job.request);
      yield* settle(job, Exit.fail(fail("Message cancelled.")));
      yield* wake(outboundWake);
    } else {
      db.retry(t, a.id);
      yield* wake(readWake);
    }
    yield* notify(t);
  });

  const remote = remoteView(
    Effect.fnUntraced(
      function* (t, messages, items, canOperate) {
        if (!(yield* isClaudeThread(t))) return [];
        const { store: db, endpoint } = yield* open();
        if (!endpoint || !db.enabled(t)) return [];
        const visible = messages.filter((m) => m.rolloverKind === undefined);
        const ids = new Set<string>(visible.map((m) => m.id));
        const trItems: C.OrchestrationV2TurnItem[] = [];
        const missing = new Set<C.MessageId>();
        for (const item of items) {
          if (item.threadId !== t) continue;
          if (isTranslatableItem(item)) {
            trItems.push(item);
            if (item.type === "user_input_request")
              ids.add(C.runtimeRequestAnswerTranslationId(item.requestId));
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
            ? [...(yield* threads.getMessagesById(t, [...missing])).values()]
            : [];
          yield* indexClaudeSources(db, t, [...visible, ...extra], trItems, true);
          yield* wake(readWake);
        }
        const keys = [...ids, ...trItems.map((i) => i.id)];
        return keys.length ? db.entries(t, keys) : [];
      },
      Effect.orElseSucceed(() => []),
    ),
  );

  return {
    isClaudeThread,
    remote,
    observe,
    control,
    cancelPending: Effect.fn("ThreadTranslation.cancelPending")(
      (threadId: C.ThreadId, id?: string) =>
        admission.withPermits(1)(
          Effect.gen(function* () {
            if (!store?.hasPending(threadId)) return;
            for (const e of store.entries(threadId, []))
              if (e.delivery === "pending" && (id === undefined || e.id === id))
                yield* control({
                  threadId,
                  action: { type: "cancel", messageId: C.MessageId.make(e.id) },
                });
          }),
        ),
    ),
    remoteUpdates: (t: C.ThreadId) =>
      Stream.unwrap(
        PubSub.subscribe(remoteChanges).pipe(
          Effect.map((sub) =>
            Stream.concat(
              Stream.make(t),
              Stream.fromSubscription(sub).pipe(
                Stream.filter((id) => id === t),
                Stream.debounce("120 millis"),
              ),
            ),
          ),
        ),
      ),
    dispatch: Effect.fn("ThreadTranslation.dispatch")(function* (
      value: TranslatableCommand,
      managesProviders: boolean,
    ) {
      if (shouldSkipDispatch(value)) return;
      const res = yield* submit({ kind: "message", value, managesProviders });
      return res?.kind === "message" ? res.result : undefined;
    }),
    launch: Effect.fn("ThreadTranslation.launch")(function* (
      value: C.OrchestrationV2ThreadLaunchInput,
    ) {
      if (!value.initialMessage) return;
      const key = Tr.sourceHash(value.commandId);
      const res = yield* submit({
        kind: "launch",
        value: {
          ...value,
          threadId: value.threadId ?? C.ThreadId.make(`translation-${key}`),
          initialMessage: {
            ...value.initialMessage,
            messageId: value.initialMessage.messageId ?? C.MessageId.make(`translation-${key}`),
          },
        },
      });
      return res?.kind === "launch" ? res.result : undefined;
    }),
  };
});

export class ThreadTranslation extends Context.Service<
  ThreadTranslation,
  Effect.Success<typeof make>
>()("t3/translation/ThreadTranslation") {}
export const layer = Layer.effect(ThreadTranslation, make);
