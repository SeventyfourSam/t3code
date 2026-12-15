import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityLatestStepTokenUsage } from "./antigravityStepUsage.ts";

const PLANNER_RESPONSE = 15;

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

const encodeVarintField = (field: number, value: number) =>
  Buffer.concat([encodeVarint(field * 8), encodeVarint(value)]);
const encodeBytesField = (field: number, value: Uint8Array) =>
  Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(value.length), value]);
const encodeTimestamp = (seconds: number, nanos = 0) =>
  Buffer.concat([
    encodeVarintField(1, seconds),
    ...(nanos > 0 ? [encodeVarintField(2, nanos)] : []),
  ]);

describe("readAntigravityLatestStepTokenUsage", () => {
  it.effect("reads live cache hit rate and per-step output token speed from the session log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const sessionId = "9fc9995a-c007-4143-84e4-466872a16e6a";
      const metadata = Buffer.concat([
        encodeBytesField(1, encodeTimestamp(1_796_216_400, 0)),
        encodeBytesField(8, encodeTimestamp(1_796_216_410, 0)),
        encodeBytesField(
          9,
          Buffer.concat([
            encodeVarintField(2, 5_000),
            encodeVarintField(3, 1_000),
            encodeVarintField(5, 95_000),
            encodeVarintField(9, 400),
            encodeVarintField(10, 600),
          ]),
        ),
      ]);
      const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
      try {
        database.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)",
        );
        database
          .prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)")
          .run(1, PLANNER_RESPONSE, metadata);
      } finally {
        database.close();
      }

      const usage = yield* readAntigravityLatestStepTokenUsage({
        profileDirectory,
        sessionId,
        contextUsage: { usedTokens: 101_000, maxTokens: 1_048_576 },
        minTimestampMs: 1_796_216_398_000,
        updatedAt: "2026-12-02T13:00:10.000Z",
      });
      assert.deepEqual(usage, {
        usedTokens: 101_000,
        maxTokens: 1_048_576,
        inputTokens: 100_000,
        cachedInputTokens: 95_000,
        outputTokens: 1_000,
        reasoningOutputTokens: 400,
        outputTokensPerSecond: 100,
        updatedAt: "2026-12-02T13:00:10.000Z",
      });

      const stale = yield* readAntigravityLatestStepTokenUsage({
        profileDirectory,
        sessionId,
        contextUsage: { usedTokens: 101_000, maxTokens: 1_048_576 },
        minTimestampMs: 1_796_216_420_000,
        updatedAt: "2026-12-02T13:00:20.000Z",
      });
      assert.isUndefined(stale);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("excludes TTFT using metadata field 6 when computing output token speed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const sessionId = "9fc9995a-c007-4143-84e4-466872a16e6b";
      const metadata = Buffer.concat([
        encodeBytesField(1, encodeTimestamp(1_796_216_400, 0)),
        encodeBytesField(6, encodeTimestamp(1_796_216_406, 0)),
        encodeBytesField(8, encodeTimestamp(1_796_216_410, 0)),
        encodeBytesField(
          9,
          Buffer.concat([
            encodeVarintField(2, 5_000),
            encodeVarintField(3, 1_000),
            encodeVarintField(5, 95_000),
            encodeVarintField(9, 400),
            encodeVarintField(10, 600),
          ]),
        ),
      ]);
      const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
      try {
        database.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)",
        );
        database
          .prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)")
          .run(1, PLANNER_RESPONSE, metadata);
      } finally {
        database.close();
      }

      const usage = yield* readAntigravityLatestStepTokenUsage({
        profileDirectory,
        sessionId,
        contextUsage: { usedTokens: 101_000, maxTokens: 1_048_576 },
        minTimestampMs: 1_796_216_398_000,
        updatedAt: "2026-12-02T13:00:10.000Z",
      });
      assert.equal(usage?.outputTokensPerSecond, 250);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
