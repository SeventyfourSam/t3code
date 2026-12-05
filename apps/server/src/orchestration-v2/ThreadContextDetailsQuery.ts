import {
  OrchestrationV2GetThreadContextDetailsError,
  type OrchestrationV2GetThreadContextDetailsInput,
  type OrchestrationV2GetThreadContextDetailsResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { resolveOrTriggerContextFilesAudit, scanContextFiles } from "./ContextFilesAuditService.ts";
import { resolveNativeCoreTranscriptPath } from "./NativeCoreStorage.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { analyzeThreadContextBreakdown } from "./ThreadContextBreakdown.ts";

export interface ThreadContextDetailsQueryShape {
  readonly getThreadContextDetails: (
    input: OrchestrationV2GetThreadContextDetailsInput,
  ) => Effect.Effect<
    OrchestrationV2GetThreadContextDetailsResult,
    OrchestrationV2GetThreadContextDetailsError
  >;
}

export class ThreadContextDetailsQuery extends Context.Reference<ThreadContextDetailsQueryShape>(
  "t3/orchestration-v2/ThreadContextDetailsQuery",
  {
    defaultValue: () => ({
      getThreadContextDetails: (input) =>
        Effect.fail(
          new OrchestrationV2GetThreadContextDetailsError({
            threadId: input.threadId,
            cause: "ThreadContextDetailsQuery is not configured.",
          }),
        ),
    }),
  },
) {}

export const layer = Layer.effect(
  ThreadContextDetailsQuery,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectService.ProjectService;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;

    const getThreadContextDetails: ThreadContextDetailsQueryShape["getThreadContextDetails"] =
      Effect.fn("ThreadContextDetailsQuery.getThreadContextDetails")(
        function* (input) {
          const records = yield* projections.getThreadRecords(
            input.threadId,
            ["providerThreads", "providerTurns", "messages", "turnItems"],
            {},
          );

          const activeCore = records.providerThreads.find(
            (pt) => pt.id === records.thread.activeProviderThreadId,
          );
          const activeDriver = activeCore?.driver ?? null;
          const activeNativeId = activeCore?.nativeThreadRef?.nativeId ?? null;

          const transcriptPath =
            activeDriver !== null && activeNativeId !== null
              ? yield* resolveNativeCoreTranscriptPath({
                  driver: activeDriver,
                  nativeId: activeNativeId,
                  stateDir: config.stateDir,
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, pathService),
                )
              : null;

          const contextBreakdown = analyzeThreadContextBreakdown({
            driver: activeDriver,
            model: records.thread.modelSelection.model,
            activeProviderThreadId: records.thread.activeProviderThreadId,
            transcriptPath,
            providerTurns: records.providerTurns,
            messages: records.messages,
            turnItems: records.turnItems,
          });

          const projectOption = yield* projects
            .getById(records.thread.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          const workspaceRoot = Option.isSome(projectOption)
            ? projectOption.value.workspaceRoot
            : null;
          const projectRoot = records.thread.worktreePath ?? workspaceRoot;

          const scan = scanContextFiles({
            projectRoot,
            fallbackProjectRoot: workspaceRoot,
          });

          const audit = resolveOrTriggerContextFilesAudit({
            stateDir: config.stateDir,
            scan,
            forceAudit: input.forceAudit,
          });

          const measuredAt = yield* DateTime.now;
          return {
            threadId: input.threadId,
            measuredAt,
            context: contextBreakdown,
            files: scan.section,
            audit,
          };
        },
        (effect, input) =>
          effect.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("failed to read thread context details", {
                threadId: input.threadId,
                cause,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadContextDetailsError({
                  threadId: input.threadId,
                  cause,
                }),
            ),
          ),
      );

    return { getThreadContextDetails };
  }),
);
