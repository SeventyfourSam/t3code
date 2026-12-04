import "~/index.css";

import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => false,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

import { ComposerMetrics } from "./ComposerMetrics";

function makeProjection(usedTokens: number): ThreadStructure {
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
          compactionAdvice: null,
        },
      },
    ],
    providerTurns: [],
    visibleTurnItems: [],
    attempts: [],
    runs: [],
  } as unknown as ThreadStructure;
}

it("shows the context tooltip while working even when compacting is disabled", async () => {
  const onCompact = vi.fn();
  await using screen = await render(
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
    </SharedTooltipProvider>,
  );

  const contextButton = screen.getByRole("button", { name: /Context/i });
  await expect.element(contextButton).toHaveAttribute("aria-disabled", "true");
  await expect.element(contextButton).not.toHaveAttribute("disabled");

  await userEvent.hover(contextButton);
  const tooltip = page.getByText(
    /120K \/ 300K \(40%\).*Active images: 3 \(~1\.4 MB\/turn\).*Wait for the current turn to finish before compacting/,
  );
  await expect.element(tooltip).toBeVisible();

  await userEvent.click(contextButton, { force: true });
  await expect.element(page.getByText("Compact conversation context?")).not.toBeInTheDocument();
  expect(onCompact).not.toHaveBeenCalled();
});

it("opens the compact confirmation dialog when idle and clickable", async () => {
  const onCompact = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <ComposerMetrics
        environmentId={EnvironmentId.make("env-1")}
        projection={makeProjection(120_000)}
        instanceId={ProviderInstanceId.make("claudeAgent")}
        model="claude-sonnet-4-5"
        providers={[]}
        sources={[]}
        canCompact={true}
        isWorking={false}
        onCompact={onCompact}
      />
    </SharedTooltipProvider>,
  );

  const contextButton = screen.getByRole("button", { name: /Context/i });
  await expect.element(contextButton).not.toHaveAttribute("aria-disabled");

  await userEvent.hover(contextButton);
  const idleTooltip = page.getByText(/120K \/ 300K \(40%\).*Active images: 3 \(~1\.4 MB\/turn\)/);
  await expect.element(idleTooltip).toBeVisible();
  await expect.element(page.getByText(/Click to compact context/)).not.toBeInTheDocument();

  await userEvent.click(contextButton);
  await expect.element(page.getByText("Compact conversation context?")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Compact" }));
  expect(onCompact).toHaveBeenCalledOnce();
});
