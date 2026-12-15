import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  buildRolloverAnchorPrompt,
  extractAntigravityNativeSummaryFromFile,
  extractClaudeNativeSummaryFromFile,
  resolveNativeCompactionSummary,
} from "../ContextRolloverSummary.ts";

it.layer(NodeServices.layer)("ContextRolloverSummary", (it) => {
  it.effect("extracts the latest verbatim isCompactSummary entry from a Claude JSONL", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rollover-summary-" });
      const jsonl = path.join(dir, "session-1.jsonl");
      yield* fs.writeFileString(
        jsonl,
        [
          JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "b1" }),
          JSON.stringify({
            type: "user",
            isCompactSummary: true,
            parentUuid: "b1",
            message: { content: "Older compaction summary" },
          }),
          JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "b2" }),
          JSON.stringify({
            type: "user",
            isCompactSummary: true,
            parentUuid: "b2",
            message: {
              content: [
                { type: "text", text: "Latest verbatim summary paragraph 1." },
                { type: "text", text: "Paragraph 2 with file paths." },
              ],
            },
          }),
          JSON.stringify({ type: "user", message: { content: "Regular prompt after compact" } }),
        ].join("\n") + "\n",
      );

      assert.equal(
        extractClaudeNativeSummaryFromFile(jsonl),
        "Latest verbatim summary paragraph 1.\nParagraph 2 with file paths.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "extracts the latest CHECKPOINT entry from Antigravity transcript_full.jsonl and strips stale log paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rollover-summary-" });
        const transcript = path.join(dir, "transcript_full.jsonl");
        yield* fs.writeFileString(
          transcript,
          [
            JSON.stringify({
              type: "CHECKPOINT",
              step_index: 100,
              content: "# Older summary\nOld body",
            }),
            JSON.stringify({
              type: "CHECKPOINT",
              step_index: 441,
              content:
                "# Resuming from a compaction\n\n## Progress\n- Finished step A\n\n# Conversation Logs\n- `<appDataDir>/brain/abc/.system_generated/logs/transcript.jsonl`",
            }),
          ].join("\n") + "\n",
        );

        assert.equal(
          extractAntigravityNativeSummaryFromFile(transcript),
          "# Resuming from a compaction\n\n## Progress\n- Finished step A",
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "resolves verbatim summaries in priority order and returns null for opaque Codex cores",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rollover-summary-" });
        const now = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");
        const agyDriver = ProviderDriverKind.make("antigravity");
        const codexDriver = ProviderDriverKind.make("codex");

        // 1. Antigravity via stateDir layout
        const agyNativeId = "da26ef36-f576-4ac2-8ef0-a8a303624cc6";
        const agyLogsDir = path.join(
          dir,
          "providers",
          "antigravity",
          "profile-1",
          "antigravity-acp",
          "brain",
          agyNativeId,
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(agyLogsDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(agyLogsDir, "transcript_full.jsonl"),
          JSON.stringify({
            type: "CHECKPOINT",
            content: "Antigravity verbatim checkpoint summary",
          }) + "\n",
        );

        const agyCore: Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef"> = {
          id: ProviderThreadId.make("pt:agy:1"),
          driver: agyDriver,
          nativeThreadRef: { driver: agyDriver, nativeId: agyNativeId, strength: "strong" },
        };
        assert.deepEqual(
          resolveNativeCompactionSummary({
            providerThread: agyCore,
            turnItems: [],
            stateDir: dir,
          }),
          {
            summary: "Antigravity verbatim checkpoint summary",
            source: "antigravity_transcript",
          },
        );

        // 2. Turn item summary takes precedence when already populated
        const compactionItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("ti:compact:1"),
          threadId: ThreadId.make("thread:1"),
          runId: RunId.make("run:1"),
          nodeId: null,
          providerThreadId: agyCore.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 10,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "compaction",
          driver: agyDriver,
          summary: "Direct turn item summary",
        };
        assert.deepEqual(
          resolveNativeCompactionSummary({
            providerThread: agyCore,
            turnItems: [compactionItem],
            stateDir: dir,
          }),
          {
            summary: "Direct turn item summary",
            source: "turn_item",
          },
        );

        // 3. Codex returns null (encrypted opaque compaction) -> caller uses active session's own model
        const codexCore: Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef"> =
          {
            id: ProviderThreadId.make("pt:codex:1"),
            driver: codexDriver,
            nativeThreadRef: {
              driver: codexDriver,
              nativeId: "01a18158-a39b-7a21-bb50-5860c834d8bf",
              strength: "strong",
            },
          };
        assert.isNull(
          resolveNativeCompactionSummary({
            providerThread: codexCore,
            turnItems: [],
            stateDir: dir,
          }),
        );

        // 4. Anchor prompt wraps summary cleanly without tool use
        const prompt = buildRolloverAnchorPrompt("Key state summary");
        assert.include(prompt, "<context_rollover_handoff>");
        assert.include(prompt, "Key state summary");
        assert.include(prompt, "Do NOT call tools");
      }).pipe(Effect.scoped),
  );
});
