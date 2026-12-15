import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ClaudeProviderCapabilities } from "../Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapter.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderSwitch from "../ProviderSwitchService.ts";

const driver = ProviderDriverKind.make("codex");
const currentInstanceId = ProviderInstanceId.make("codex_primary");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const capabilitiesWithoutModelSwitch = {
  ...CodexProviderCapabilities,
  sessions: { ...CodexProviderCapabilities.sessions, supportsModelSwitchInSession: false },
};

function makeProjection(
  extra?: Partial<OrchestrationV2ThreadProjection>,
): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: ThreadId.make("thread_switch_service"),
      modelSelection: { instanceId: currentInstanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: "/repo",
    },
    providerSessions: [],
    providerThreads: [],
    ...extra,
  } as unknown as OrchestrationV2ThreadProjection;
}

function layerTest(
  metadata: Readonly<
    Record<
      string,
      {
        continuationKey: string;
        driver?: ProviderDriverKind;
        capabilities?: OrchestrationV2ProviderCapabilities;
      }
    >
  >,
) {
  const adapters = Object.keys(metadata).map((id): ProviderAdapter.ProviderAdapter["Service"] => ({
    instanceId: ProviderInstanceId.make(id),
    driver: metadata[id]?.driver ?? driver,
    getCapabilities: () =>
      Effect.succeed(metadata[id]?.capabilities ?? capabilitiesWithoutModelSwitch),
    planSelectionTransition: () => Effect.succeed({ type: "restart_session" }),
    openSession: () => Effect.die("ProviderSwitchService tests do not open sessions."),
  }));
  const continuationKeys = Object.fromEntries(
    Object.entries(metadata).map(([id, value]) => [id, value.continuationKey]),
  );
  return ProviderSwitch.layer.pipe(
    Layer.provide(ProviderAdapterRegistry.layerFromAdapters(adapters, { continuationKeys })),
  );
}

it.effect(
  "rejects foreign history for custom Claude instances and accepts a fresh conversation",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const targetModelSelection = {
        instanceId: ProviderInstanceId.make("work-assistant"),
        model: "test-model",
      };
      const draft = makeProjection();
      const history = {
        ...draft,
        thread: {
          ...draft.thread,
          activeProviderThreadId: ProviderThreadId.make("provider-thread:native"),
        },
        providerSessions: [
          {
            id: ProviderSessionId.make("dead_session"),
            providerInstanceId: currentInstanceId,
            status: "stopped",
            cwd: "/repo",
            capabilities: capabilitiesWithoutModelSwitch,
            updatedAt: DateTime.add(now, { seconds: 1 }),
          },
        ],
        providerThreads: [
          {
            id: ProviderThreadId.make("provider-thread:native"),
            driver,
            providerInstanceId: currentInstanceId,
            providerSessionId: ProviderSessionId.make("dead_session"),
            appThreadId: draft.thread.id,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: "native-thread:abc", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const imported = {
        ...draft,
        thread: { ...draft.thread, historyOrigin: "v1_import" as const },
      };

      for (const source of [history, imported]) {
        const rejected = yield* service
          .plan({ projection: source, targetModelSelection })
          .pipe(Effect.flip);
        assert.include(String(rejected.cause), "Claude Code cannot receive conversation history");
      }
      for (const input of [{ projection: history, freshContext: true }, { projection: draft }]) {
        const accepted = yield* service.plan({ ...input, targetModelSelection });
        assert.equal(accepted.transition.type, "create_with_handoff");
      }
    }).pipe(
      Effect.provide(
        layerTest({
          [currentInstanceId]: { continuationKey: "codex:primary" },
          "work-assistant": {
            continuationKey: "claude:work",
            driver: ProviderDriverKind.make("claudeAgent"),
            capabilities: ClaudeProviderCapabilities,
          },
        }),
      ),
    ),
);
