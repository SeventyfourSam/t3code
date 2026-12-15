import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudeAdapter from "../ClaudeAdapter.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "../ClaudeQueryFake.ts";

const layerAdapterTest = AdapterHarness.testLayer();
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};
const RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const NOOP_RESOLVE_SETTINGS: typeof ClaudeSdk.resolveSettings = async () => ({
  effective: {},
  provenance: {},
  sources: [],
});

describe("ClaudeAdapter custom", () => {
  it("pins Claude's tool search on unless explicitly disabled", () => {
    const override = ClaudeAdapter.claudeToolSearchOverride;
    for (const value of [undefined, "auto", "auto:10", "auto:99.5", "auto:x", "auto:Infinity"]) {
      assert.equal(override(value), "true", String(value));
    }
    for (const value of ["true", "false", "auto:0", "auto:100", "auto:-5", "auto:150"]) {
      assert.isUndefined(override(value), value);
    }
  });

  it.effect(
    "measures streamed output speed after first content, excluding prompt and tool time",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-",
        });
        const fake = yield* makeFakeClaudeQueryRunner({
          sessionId: "11111111-1111-4111-8111-111111111111",
          manual: true,
        });
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path,
          random,
          idAllocator,
          queryRunner: fake.runner,
          resolveSettings: NOOP_RESOLVE_SETTINGS,
        });
        const threadId = ThreadId.make("thread-claude-speed");
        const harness = yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-speed"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
          promptSuggestions: Effect.succeed(false),
          backgroundCompaction: Effect.succeed(false),
        });
        const thread = yield* harness.ensureThread({
          threadId,
          title: "Claude speed test",
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });
        const attemptId = RunAttemptId.make("attempt-speed-1");
        yield* harness.session.startTurn({
          appThread: {
            ...thread.appThread,
            activeProviderThreadId: thread.currentProviderThread().id,
            updatedAt: yield* DateTime.now,
          },
          threadId,
          runId: RunId.make("run-speed-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId,
          rootNodeId: NodeId.make("node-speed-1"),
          providerThread: thread.currentProviderThread(),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-speed-1"),
            text: "Continue.",
            attachments: [],
          },
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        const zeroUsage = {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        };
        const delta = F.streamDelta({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello" },
        });
        yield* fake.controller.emit(
          F.streamDelta({ type: "message_start", message: { id: "msg_speed", usage: zeroUsage } }),
        );
        yield* fake.controller.emit(
          F.streamDelta({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
        );
        yield* TestClock.adjust("10 seconds");
        yield* fake.controller.emit(delta);
        yield* TestClock.adjust("2 seconds");
        yield* fake.controller.emit(delta);
        yield* fake.controller.emit(
          F.streamDelta({
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { ...zeroUsage, input_tokens: 10, output_tokens: 384 },
          }),
        );
        yield* fake.controller.emit(F.result({ result: "Done." }));
        yield* harness.awaitMatchingEvent(() => harness.terminals().length >= 1, "terminal #1");
        assert.deepEqual(
          harness
            .eventsOf("provider_turn.updated")
            .flatMap((event) =>
              event.providerTurn.tokenUsage?.outputTokensPerSecond != null
                ? [event.providerTurn.tokenUsage.outputTokensPerSecond]
                : [],
            ),
          [192],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});
