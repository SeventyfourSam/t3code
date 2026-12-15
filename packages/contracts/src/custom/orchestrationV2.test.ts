import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { OrchestrationV2ProviderThreadJson } from "../orchestrationV2.ts";

describe("provider thread native history pruning (custom)", () => {
  it("round-trips nativeHistoryPrunedAt as ISO strings through JSON storage", () => {
    const s = Schema.fromJsonString(OrchestrationV2ProviderThreadJson);
    const [decode, encode] = [Schema.decodeUnknownSync(s), Schema.encodeSync(s)];
    const prunedAt = "2026-12-05T00:58:13.558Z";
    const base = {
      id: "provider-thread-pruned",
      driver: "antigravity",
      providerInstanceId: "antigravity",
      appThreadId: "thread-1",
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 12,
      handoffIds: [],
      pendingRollover: false,
      nativeHistoryPrunedAt: prunedAt,
      freedNativeBytes: 133123042,
      createdAt: "2026-12-02T15:16:24.334Z",
      updatedAt: "2026-12-05T00:58:13.559Z",
      ...Object.fromEntries(
        "providerSessionId ownerNodeId nativeThreadRef nativeConversationHeadRef forkedFrom"
          .split(" ")
          .map((k) => [k, null]),
      ),
    };
    const decoded = decode(JSON.stringify(base));
    expect(decoded.nativeHistoryPrunedAt).not.toBeNull();
    expect(decoded.nativeHistoryPrunedAt).toBeDefined();
    expect(DateTime.formatIso(decoded.nativeHistoryPrunedAt!)).toBe(prunedAt);
    expect(decoded.freedNativeBytes).toBe(133123042);

    const reEncoded = encode(decoded);
    expect(JSON.parse(reEncoded)).toMatchObject({
      nativeHistoryPrunedAt: prunedAt,
      freedNativeBytes: 133123042,
    });
    expect(decode(reEncoded)).toEqual(decoded);
    expect(
      decode(JSON.stringify({ ...base, nativeHistoryPrunedAt: null })).nativeHistoryPrunedAt,
    ).toBeNull();
  });
});
