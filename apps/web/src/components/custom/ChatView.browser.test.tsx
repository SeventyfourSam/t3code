import { createMemoryHistory } from "@tanstack/react-router";
import {
  ProviderInstanceId,
  WS_METHODS,
  type ThreadTranslationObserveInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  ENVIRONMENT_ID,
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

it("switches Claude prompt text from the action row below the bubble", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await page.viewport(1280, 800);
  const thread = threadWithHistory("translated", 1, {
    instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId),
    model: "claude-opus-4-6",
  });
  using _environment = installFakeEnvironment([thread], {
    providers: [CLAUDE_PROVIDER],
    settings: { translation: { endpoint: "https://example.invalid/translate", model: "test" } },
  });
  using _translation = answerRpc(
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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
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
