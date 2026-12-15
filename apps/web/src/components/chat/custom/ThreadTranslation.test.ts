import { MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getPendingTranslationMessageIds } from "./ThreadTranslation";

describe("getPendingTranslationMessageIds", () => {
  it("returns only pending and dispatching entry ids", () => {
    const ids = getPendingTranslationMessageIds([
      { id: "m-pending", delivery: "pending" },
      { id: "m-dispatching", delivery: "dispatching" },
      { id: "m-sent", delivery: "sent" },
      { id: "m-rejected", delivery: "rejected" },
      { id: "m-read", delivery: null },
    ]);

    expect(ids).toEqual(new Set([MessageId.make("m-pending"), MessageId.make("m-dispatching")]));
  });

  it("returns a stable empty set when no entries are awaiting delivery", () => {
    const emptyA = getPendingTranslationMessageIds(undefined);
    const emptyB = getPendingTranslationMessageIds([{ id: "m-sent", delivery: "sent" }]);

    expect(emptyA.size).toBe(0);
    expect(emptyB).toBe(emptyA);
  });
});
