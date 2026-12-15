import { assert, describe, it } from "@effect/vitest";

import { t3AcpPromptWithInstructions } from "../orchestrationInstructions.ts";

describe("T3 ACP instructions (custom)", () => {
  it("omits ACP terminal fallback on native HTTP MCP and browser notes without browser access", () => {
    const httpOnly = t3AcpPromptWithInstructions({
      prompt: "Hi.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        hasNativeHttpMcp: true,
      },
    });
    assert.notInclude(httpOnly, "ACP fallback:");
    assert.notInclude(httpOnly, "## T3 Code browser");

    const stdioWithBrowser = t3AcpPromptWithInstructions({
      prompt: "Hi.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: true,
        hasNativeHttpMcp: false,
      },
    });
    assert.include(stdioWithBrowser, "ACP fallback:");
    assert.include(stdioWithBrowser, "## T3 Code browser");
  });
});
