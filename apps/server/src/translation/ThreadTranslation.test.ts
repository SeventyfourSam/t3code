import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Translation from "./ThreadTranslation.ts";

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
  Layer.provide(Layer.mock(DocumentText)({})),
  Layer.provide(Layer.mock(ThreadLaunchService)({})),
  Layer.provide(
    Layer.mock(ThreadManagementService)({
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
