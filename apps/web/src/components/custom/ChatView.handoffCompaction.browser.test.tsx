import { createMemoryHistory } from "@tanstack/react-router";
import {
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  WS_METHODS,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { makeThreadProjectionFixture } from "~/test-fixtures";
import {
  CLAUDE_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- replaces only the socket ConnectionDriver with fakeEnvironment's in-process fakeDriver
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

it("fits the five live composer metrics below the prompt on a phone-width viewport", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(360, 780);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const modelSelection = { instanceId: CLAUDE, model: "claude-opus-4-6" };
  const baseThread = threadWithHistory("composer-metrics", 3, modelSelection);
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: baseThread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  const thread = { ...baseThread, providerThreads: [providerThread] };
  const quotaReads = vi.fn((_input: { readonly usageOnly?: boolean }) =>
    Effect.succeed({ providers: [] }),
  );
  using _environment = installFakeEnvironment([thread], {
    providers: [
      {
        ...CLAUDE_PROVIDER,
        usageLimits: {
          checkedAt: DateTime.formatIso(at),
          windows: [
            {
              id: "five_hour",
              label: "Session",
              kind: "session",
              windowDurationMins: 300,
              usedPercent: 30,
            },
            {
              id: "seven_day",
              label: "Weekly",
              kind: "weekly",
              windowDurationMins: 10080,
              usedPercent: 80,
            },
          ],
        },
      },
    ],
  });
  const baseProjection = makeThreadProjectionFixture();
  using _subscribeThread = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.subscribeThread,
    (input: { readonly threadId: typeof thread.id }) =>
      input.threadId !== thread.id
        ? Stream.never
        : Stream.concat(
            Stream.fromIterable<OrchestrationV2ThreadStreamItem>([
              {
                kind: "snapshot",
                snapshotSequence: 1,
                projection: {
                  ...baseProjection,
                  thread: {
                    ...baseProjection.thread,
                    id: thread.id,
                    projectId: PROJECT_ID,
                    title: thread.title,
                    providerInstanceId: CLAUDE,
                    modelSelection,
                    branch: "main",
                    activeProviderThreadId: providerThread.id,
                    lineage: {
                      rootThreadId: thread.id,
                      parentThreadId: null,
                      relationshipToParent: null,
                    },
                    createdAt: at,
                    updatedAt: at,
                    lastVisitedAt: at,
                  },
                  runs: [...thread.runs],
                  providerThreads: [providerThread],
                  providerTurns: [
                    {
                      id: ProviderTurnId.make("meter-turn"),
                      providerThreadId: providerThread.id,
                      nodeId: NodeId.make("meter-node"),
                      runAttemptId: RunAttemptId.make("meter-attempt"),
                      nativeTurnRef: null,
                      ordinal: 1,
                      status: "completed",
                      startedAt: at,
                      completedAt: DateTime.add(at, { seconds: 4 }),
                      tokenUsage: {
                        usedTokens: 8300,
                        maxTokens: 10000,
                        inputTokens: 8000,
                        cachedInputTokens: 7840,
                        outputTokensPerSecond: 192,
                        updatedAt: DateTime.formatIso(at),
                      },
                    },
                  ],
                  turnItems: [...thread.items],
                  visibleTurnItems: thread.items.map((item, position) => ({
                    position,
                    visibility: "local" as const,
                    sourceThreadId: thread.id,
                    sourceItemId: item.id,
                    item,
                  })),
                  updatedAt: at,
                },
              },
              { kind: "synchronized" },
            ]),
            Stream.never,
          ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _reads = answerRpc(
    WS_METHODS.serverRefreshProviders,
    (input: { readonly usageOnly?: boolean }) =>
      input.usageOnly ? quotaReads(input) : Effect.succeed({ providers: [] }),
  );
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const container = document.createElement("div");
  container.id = "root";
  container.style.height = "100dvh";
  await using _app = await render(<AppRoot router={router} />, { container, router: false });
  await expect.element(page.getByText("192 tok/s", { exact: false })).toBeInTheDocument();
  const strip = document.querySelector<HTMLElement>("[data-composer-metrics]")!;
  for (const value of ["8.3K", "98%", "5h 70%", "7d 20%"])
    expect(strip.textContent).toContain(value);
  expect(quotaReads).not.toHaveBeenCalled();
  await page.getByRole("button", { name: /Five-hour quota remaining/ }).click();
  await expect
    .poll(() => quotaReads.mock.calls)
    .toEqual([[expect.objectContaining({ instanceId: CLAUDE, usageOnly: true })]]);
  expect(strip.clientWidth).toBeGreaterThan(0);
  expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
  expect(strip.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    document.querySelector("[data-chat-composer-transition-prompt]")!.getBoundingClientRect()
      .bottom,
  );
});
