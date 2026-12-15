import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { OrchestrationV2ProviderThreadJson } from "../orchestrationV2.ts";

describe("provider thread native history pruning (custom)", () => {
  it("round-trips nativeHistoryPrunedAt as ISO strings through JSON storage", () => {
    const jsonSchema = Schema.fromJsonString(OrchestrationV2ProviderThreadJson);
    const decodeFromJson = Schema.decodeUnknownSync(jsonSchema);
    const encodeToJson = Schema.encodeSync(jsonSchema);

    const decoded = decodeFromJson(
      JSON.stringify({
        id: "provider-thread-pruned",
        driver: "antigravity",
        providerInstanceId: "antigravity",
        providerSessionId: null,
        appThreadId: "thread-1",
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 12,
        handoffIds: [],
        forkedFrom: null,
        pendingRollover: false,
        nativeHistoryPrunedAt: "2026-12-05T00:58:13.558Z",
        freedNativeBytes: 133123042,
        createdAt: "2026-12-02T15:16:24.334Z",
        updatedAt: "2026-12-05T00:58:13.559Z",
      }),
    );

    expect(decoded.nativeHistoryPrunedAt).not.toBeNull();
    expect(decoded.nativeHistoryPrunedAt).toBeDefined();
    expect(DateTime.formatIso(decoded.nativeHistoryPrunedAt!)).toBe("2026-12-05T00:58:13.558Z");
    expect(decoded.freedNativeBytes).toBe(133123042);

    const reEncoded = encodeToJson(decoded);
    expect(JSON.parse(reEncoded)).toMatchObject({
      nativeHistoryPrunedAt: "2026-12-05T00:58:13.558Z",
      freedNativeBytes: 133123042,
    });
    expect(decodeFromJson(reEncoded)).toEqual(decoded);

    const decodedNull = decodeFromJson(
      JSON.stringify({
        ...JSON.parse(reEncoded),
        nativeHistoryPrunedAt: null,
      }),
    );
    expect(decodedNull.nativeHistoryPrunedAt).toBeNull();
  });
});
