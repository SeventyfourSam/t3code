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
  type ThreadTranslationObserveInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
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

const CLAUDE = ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId);
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

async function mountThreadApp(threadId: string, height?: string) {
  const style = Object.assign(document.createElement("style"), { textContent: stylesheet });
  document.head.append(style);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
  );
  await router.load();
  const container = height
    ? Object.assign(document.createElement("div"), { id: "root", style: `height:${height}` })
    : undefined;
  const app = await render(<AppRoot router={router} />, {
    ...(container ? { container } : {}),
    router: false,
  });
  return {
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      style.remove();
    },
  };
}

it("switches Claude prompt text from the action row below the bubble", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("translated", 1, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  using _env = installFakeEnvironment([thread], {
    providers: [CLAUDE_PROVIDER],
    settings: { translation: { endpoint: "https://example.invalid/translate", model: "test" } },
  });
  using _tr = answerRpc(
    WS_METHODS.threadTranslationObserve,
    ({ messageIds }: ThreadTranslationObserveInput) =>
      Stream.make({
        available: true,
        enabled: true,
        entries: messageIds.includes(thread.runs[0]!.userMessageId)
          ? [
              {
                id: thread.runs[0]!.userMessageId,
                status: "ready",
                delivery: "sent",
                original: "测试",
                text: "translated: question 0",
                revision: 1,
              },
            ]
          : [],
      }),
  );
  await using _app = await mountThreadApp(thread.id);
  const toggle = page.getByRole("button", { name: "Show translation", exact: true });
  await expect.element(toggle).toBeInTheDocument();
  const metrics = document.querySelector<HTMLElement>(
    "[data-chat-composer-footer] [data-composer-metrics]",
  )!;
  const footer = metrics.closest("[data-chat-composer-footer]")!.getBoundingClientRect();
  const row = metrics.getBoundingClientRect();
  const actions = document
    .querySelector("[data-chat-composer-actions=right]")!
    .getBoundingClientRect();
  expect(Math.abs(row.x + row.width / 2 - footer.x - footer.width / 2)).toBeLessThan(2);
  expect(Math.abs(row.y + row.height / 2 - actions.y - actions.height / 2)).toBeLessThan(2);
  expect(getComputedStyle(metrics).getPropertyValue("--thread-provider-color").trim()).toBe(
    "#d97757",
  );
  const bubble = document.querySelector("[data-user-message-bubble]")!;
  expect(bubble.textContent).toContain("测试");
  expect(toggle.element().closest("[data-user-message-bubble]")).toBeNull();
  expect(toggle.element().previousElementSibling?.getAttribute("aria-label")).toBe("Copy message");
  expect(toggle.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
    bubble.getBoundingClientRect().bottom,
  );
  await expect
    .element(page.getByRole("button", { name: "Copy prompt link" }))
    .not.toBeInTheDocument();
  await userEvent.click(toggle);
  expect(bubble.textContent).toContain("translated: question 0");
  await userEvent.click(page.getByRole("button", { name: "Show original", exact: true }));
  expect(bubble.textContent).toContain("测试");
});

it("fits the five live composer metrics below the prompt on a phone-width viewport", async () => {
  const prev = { w: window.innerWidth, h: window.innerHeight };
  await page.viewport(360, 780);
  await using _vp = { [Symbol.asyncDispose]: () => page.viewport(prev.w, prev.h) };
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
  using _env = installFakeEnvironment([thread], {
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
  const baseProj = makeThreadProjectionFixture();
  using _sub = answerRpc(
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
                  ...baseProj,
                  thread: {
                    ...baseProj.thread,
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
  using _reads = answerRpc(
    WS_METHODS.serverRefreshProviders,
    (input: { readonly usageOnly?: boolean }) =>
      input.usageOnly ? quotaReads(input) : Effect.succeed({ providers: [] }),
  );
  await using _app = await mountThreadApp(thread.id, "100dvh");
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
