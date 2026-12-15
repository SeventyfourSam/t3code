import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "../threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [],
};

describe("buildThreadActionMenuItems (custom)", () => {
  it("shows the translation preference only when the active thread supports it", () => {
    expect(buildThreadActionMenuItems(baseState).some((item) => item.id === "auto-translate")).toBe(
      false,
    );
    for (const enabled of [true, false]) {
      const menu = buildThreadActionMenuItems({ ...baseState, translationEnabled: enabled });
      expect(menu.find((item) => item.id === "auto-translate")?.checked).toBe(enabled);
    }
  });
});
