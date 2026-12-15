import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { render } from "../../../../test/render";
import { ComposerMetrics } from "./ComposerMetrics";

const CLAUDE = ProviderInstanceId.make("claudeAgent");

const renderMetrics = (
  usedTokens: number,
  opts: {
    canCompact: boolean;
    isWorking: boolean;
    advice?: {
      readonly decision: "suggest_compact" | "suggest_new_thread";
      readonly reason: string;
      readonly evaluatedAt: string;
    };
  },
) => {
  const onCompact = vi.fn();
  const projection = {
    thread: {
      activeProviderThreadId: "pt-1",
      modelSelection: { instanceId: CLAUDE, model: "claude-sonnet-4-5" },
    },
    providerThreads: [
      {
        id: "pt-1",
        providerInstanceId: CLAUDE,
        updatedAt: DateTime.makeUnsafe("2026-12-04T00:00:00.000Z"),
        contextUsage: {
          usedTokens,
          maxTokens: 1_000_000,
          effectiveLimitTokens: 300_000,
          activeImageCount: 3,
          activeImageBytes: 1_500_000,
          compactionAdvice: opts.advice ?? null,
        },
      },
    ],
    providerTurns: [],
    visibleTurnItems: [],
    attempts: [],
    runs: [],
  } as unknown as ThreadStructure;
  return render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <SharedTooltipProvider>
        <ComposerMetrics
          environmentId={EnvironmentId.make("env-1")}
          projection={projection}
          instanceId={CLAUDE}
          model="claude-sonnet-4-5"
          providers={[]}
          sources={[]}
          canCompact={opts.canCompact}
          isWorking={opts.isWorking}
          onCompact={onCompact}
        />
      </SharedTooltipProvider>
    </RegistryContext.Provider>,
  ).then((screen) => ({ screen, onCompact }));
};

it("shows the multi-line context tooltip while working even when compacting is disabled", async () => {
  const { screen, onCompact } = await renderMetrics(120_000, {
    canCompact: false,
    isWorking: true,
  });
  await using _s = screen;
  const btn = screen.getByRole("button", { name: /Context/i });
  await expect.element(btn).toHaveAttribute("aria-disabled", "true");
  await expect.element(btn).not.toHaveAttribute("disabled");
  await userEvent.hover(btn);
  for (const text of [
    "Context usage",
    "120K / 300K",
    "40%",
    "Active images",
    "Wait for the current turn to finish before compacting",
  ])
    await expect.element(page.getByText(text)).toBeVisible();
  await userEvent.click(btn, { force: true });
  await expect.element(page.getByText("Compact conversation context?")).not.toBeInTheDocument();
  expect(onCompact).not.toHaveBeenCalled();
});

it("keeps suggest button concise without suffix and shows structured advice in tooltip", async () => {
  const { screen, onCompact } = await renderMetrics(239_700, {
    canCompact: true,
    isWorking: false,
    advice: {
      decision: "suggest_compact",
      reason: "Current task milestone completed and safe to compact",
      evaluatedAt: "2026-12-04T00:00:00.000Z",
    },
  });
  await using _s = screen;
  const btn = screen.getByRole("button", { name: /Context/i });
  await expect.element(btn).not.toHaveAttribute("aria-disabled");
  expect(btn.element().textContent).toBe("Context window used 239.7K");
  await userEvent.hover(btn);
  await expect.element(page.getByText("Compact suggested")).toBeVisible();
  await expect
    .element(page.getByText("Current task milestone completed and safe to compact"))
    .toBeVisible();
  await userEvent.click(btn);
  await expect.element(page.getByText("Compact conversation context?")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Compact" }));
  expect(onCompact).toHaveBeenCalledOnce();
});
