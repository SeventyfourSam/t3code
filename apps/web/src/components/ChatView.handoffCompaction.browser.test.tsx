import { createMemoryHistory } from "@tanstack/react-router";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  NodeId,
  RunAttemptId,
  WS_METHODS,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const thread = threadWithHistory(threadId, 3, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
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
  return { ...thread, providerThreads: [providerThread] };
}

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
  const thread = coldClaudeThread("composer-metrics");
  const quotaReads = vi.fn((_input: { readonly usageOnly?: boolean }) =>
    Effect.succeed({ providers: [] }),
  );
  const providerThread = thread.providerThreads[0]!;
  const at = providerThread.updatedAt;
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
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
      },
    ],
    {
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
    },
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
  // AppRoot supplies its own router.
  const container = document.createElement("div");
  container.id = "root";
  container.style.height = "100dvh";
  await using _app = await render(<AppRoot router={router} />, { container, router: false });
  await expect.element(page.getByText("192 tok/s", { exact: false })).toBeInTheDocument();
  const strip = document.querySelector<HTMLElement>("[data-composer-metrics]")!;
  for (const value of ["83%", "98%", "5h 70%", "7d 20%"])
    expect(strip.textContent).toContain(value);
  expect(quotaReads).not.toHaveBeenCalled();
  await page.getByRole("button", { name: /Five-hour quota remaining/ }).click();
  await expect
    .poll(() => quotaReads.mock.calls)
    .toEqual([[expect.objectContaining({ instanceId: CLAUDE, usageOnly: true })]]);
  expect(strip.clientWidth).toBeGreaterThan(0);
  expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
  expect(strip.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    document.querySelector("form[data-chat-composer-form]")!.getBoundingClientRect().bottom,
  );
});

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

it("drops the compact offer on a cold Claude thread while /clear is armed", async () => {
  // At phone width, dismissing the fresh-session notice collapses the composer and hides the chip.
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  // The first test's model pick stays on thread-claude's draft, so this one uses its own thread.
  const thread = coldClaudeThread("thread-claude-cleared");
  using _environment = installFakeEnvironment([thread], { providers: [CLAUDE_PROVIDER] });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const chip = page.getByRole("button", { name: "Compact 250k tokens of history before sending" });
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(chip).toBeVisible();
  await expect.element(compactAndSend).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "/clear");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Your next message starts a fresh session")).toBeVisible();
  await expect.element(chip).not.toBeInTheDocument();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();

  await page.getByRole("button", { name: "Keep the current session" }).click();
  await expect.element(chip).toBeVisible();
  await expect.element(compactAndSend).toBeVisible();
});

it("/compact stays in the slash menu while a turn runs, since a typed command queues", async () => {
  const history = threadWithHistory("compact-mid-turn", 2, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  using _environment = installFakeEnvironment([history], { providers: [CLAUDE_PROVIDER] });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${history.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 1 for ${history.id}.`)).toBeVisible();
  const compact = page.getByRole("option", { name: /^\/compact/ });

  await userEvent.type(page.getByTestId("composer-editor"), "/compact");
  await expect.element(compact).toBeVisible();

  const running = { ...history.runs[1]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(history.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Steer message" })).toBeVisible();
  await expect.element(compact).toBeVisible();
});
