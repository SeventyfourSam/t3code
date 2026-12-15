import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../../test/render";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { ComposerMetrics } from "./ComposerMetrics";

function makeProjection(
  usedTokens: number,
  compactionAdvice: {
    readonly decision: "suggest_compact" | "suggest_new_thread";
    readonly reason: string;
    readonly evaluatedAt: string;
  } | null = null,
): ThreadStructure {
  return {
    thread: {
      activeProviderThreadId: "pt-1",
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-5",
      },
    },
    providerThreads: [
      {
        id: "pt-1",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        updatedAt: DateTime.makeUnsafe("2026-12-04T00:00:00.000Z"),
        contextUsage: {
          usedTokens,
          maxTokens: 1_000_000,
          effectiveLimitTokens: 300_000,
          activeImageCount: 3,
          activeImageBytes: 1_500_000,
          compactionAdvice,
        },
      },
    ],
    providerTurns: [],
    visibleTurnItems: [],
    attempts: [],
    runs: [],
  } as unknown as ThreadStructure;
}

it("shows the multi-line context tooltip while working even when compacting is disabled", async () => {
  const onCompact = vi.fn();
  await using screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <SharedTooltipProvider>
        <ComposerMetrics
          environmentId={EnvironmentId.make("env-1")}
          projection={makeProjection(120_000)}
          instanceId={ProviderInstanceId.make("claudeAgent")}
          model="claude-sonnet-4-5"
          providers={[]}
          sources={[]}
          canCompact={false}
          isWorking={true}
          onCompact={onCompact}
        />
      </SharedTooltipProvider>
    </RegistryContext.Provider>,
  );

  const contextButton = screen.getByRole("button", { name: /Context/i });
  await expect.element(contextButton).toHaveAttribute("aria-disabled", "true");
  await expect.element(contextButton).not.toHaveAttribute("disabled");

  await userEvent.hover(contextButton);
  await expect.element(page.getByText("Context usage")).toBeVisible();
  await expect.element(page.getByText("120K / 300K")).toBeVisible();
  await expect.element(page.getByText("40%")).toBeVisible();
  await expect.element(page.getByText("Active images")).toBeVisible();
  await expect
    .element(page.getByText("Wait for the current turn to finish before compacting"))
    .toBeVisible();

  await userEvent.click(contextButton, { force: true });
  await expect.element(page.getByText("Compact conversation context?")).not.toBeInTheDocument();
  expect(onCompact).not.toHaveBeenCalled();
});

it("keeps suggest button concise without suffix and shows structured advice in tooltip", async () => {
  const onCompact = vi.fn();
  await using screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <SharedTooltipProvider>
        <ComposerMetrics
          environmentId={EnvironmentId.make("env-1")}
          projection={makeProjection(239_700, {
            decision: "suggest_compact",
            reason: "Current task milestone completed and safe to compact",
            evaluatedAt: "2026-12-04T00:00:00.000Z",
          })}
          instanceId={ProviderInstanceId.make("claudeAgent")}
          model="claude-sonnet-4-5"
          providers={[]}
          sources={[]}
          canCompact={true}
          isWorking={false}
          onCompact={onCompact}
        />
      </SharedTooltipProvider>
    </RegistryContext.Provider>,
  );

  const contextButton = screen.getByRole("button", { name: /Context/i });
  await expect.element(contextButton).not.toHaveAttribute("aria-disabled");
  expect(contextButton.element().textContent).toBe("Context window used 239.7K");

  await userEvent.hover(contextButton);
  await expect.element(page.getByText("Compact suggested")).toBeVisible();
  await expect
    .element(page.getByText("Current task milestone completed and safe to compact"))
    .toBeVisible();

  await userEvent.click(contextButton);
  await expect.element(page.getByText("Compact conversation context?")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Compact" }));
  expect(onCompact).toHaveBeenCalledOnce();
});
