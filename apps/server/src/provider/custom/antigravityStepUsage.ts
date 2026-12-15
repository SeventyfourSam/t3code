// oxlint-disable effecttsgo/node-builtin-import -- SQLite step log reader requires sync lstat/path check before opening read-only DatabaseSync
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type {
  OrchestrationV2ProviderTurnTokenUsage,
  ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

const NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PLANNER_RESPONSE_STEP_TYPE = 15;

type ProtobufFieldValue = number | bigint | Uint8Array;
type ProtobufFields = Map<number, ProtobufFieldValue[]>;

function decodeProtobufFields(bytes: Uint8Array): ProtobufFields {
  let offset = 0;
  const result: ProtobufFields = new Map();
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: ProtobufFieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
      if (wire !== 2) continue;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    const entries = result.get(number) ?? [];
    entries.push(value);
    result.set(number, entries);
  }
  return result;
}

const protoNumberAt = (fields: ProtobufFields, key: number) => {
  const entry = fields.get(key)?.[0];
  return typeof entry === "number" && Number.isFinite(entry) && entry >= 0 ? Math.trunc(entry) : 0;
};

const protoBytesAt = (fields: ProtobufFields, key: number) => {
  const entry = fields.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};

const protoTimestampMs = (fields: ProtobufFields, key: number): number | undefined => {
  const bytes = protoBytesAt(fields, key);
  if (bytes === undefined) return undefined;
  const nested = decodeProtobufFields(bytes);
  const seconds = protoNumberAt(nested, 1);
  return seconds > 0
    ? seconds * 1_000 + Math.floor(protoNumberAt(nested, 2) / 1_000_000)
    : undefined;
};

function parseAntigravityStepTokenUsage(input: {
  readonly metadata: Uint8Array;
  readonly contextUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly minTimestampMs?: number;
  readonly updatedAt: string;
}): OrchestrationV2ProviderTurnTokenUsage | undefined {
  let root: ProtobufFields;
  let usage: ProtobufFields;
  try {
    root = decodeProtobufFields(input.metadata);
    const usageBytes = protoBytesAt(root, 9);
    if (usageBytes === undefined) return undefined;
    usage = decodeProtobufFields(usageBytes);
  } catch {
    return undefined;
  }
  const createdAtMs = protoTimestampMs(root, 1);
  const firstChunkAtMs = protoTimestampMs(root, 6);
  const completedAtMs = protoTimestampMs(root, 8) ?? createdAtMs;
  if (
    input.minTimestampMs !== undefined &&
    completedAtMs !== undefined &&
    completedAtMs < input.minTimestampMs
  ) {
    return undefined;
  }
  const uncachedInput = protoNumberAt(usage, 2);
  const cacheCreation = protoNumberAt(usage, 4);
  const cachedInput = protoNumberAt(usage, 5);
  const inputTokens = uncachedInput + cacheCreation + cachedInput;
  const reasoningRaw = protoNumberAt(usage, 9);
  const outputTokens = Math.max(protoNumberAt(usage, 3), reasoningRaw + protoNumberAt(usage, 10));
  const reasoningOutputTokens = Math.min(outputTokens, reasoningRaw);
  if (inputTokens <= 0 && outputTokens <= 0) return undefined;
  const decodeStartedAtMs =
    firstChunkAtMs !== undefined &&
    completedAtMs !== undefined &&
    firstChunkAtMs < completedAtMs &&
    (createdAtMs === undefined || firstChunkAtMs >= createdAtMs)
      ? firstChunkAtMs
      : createdAtMs;
  const durationMs =
    decodeStartedAtMs !== undefined &&
    completedAtMs !== undefined &&
    completedAtMs > decodeStartedAtMs
      ? completedAtMs - decodeStartedAtMs
      : undefined;
  const outputTokensPerSecond =
    outputTokens > 0 && durationMs !== undefined && durationMs > 0
      ? (1_000 * outputTokens) / durationMs
      : undefined;
  const usedTokens = Math.max(
    0,
    Math.trunc(input.contextUsage?.usedTokens ?? inputTokens + outputTokens),
  );
  const maxTokens = input.contextUsage?.maxTokens;
  return {
    usedTokens,
    ...(maxTokens !== undefined && maxTokens !== null
      ? { maxTokens: Math.max(0, Math.trunc(maxTokens)) }
      : {}),
    ...(inputTokens > 0
      ? { inputTokens, cachedInputTokens: Math.min(cachedInput, inputTokens) }
      : {}),
    ...(outputTokens > 0 ? { outputTokens, reasoningOutputTokens } : {}),
    ...(outputTokensPerSecond !== undefined && Number.isFinite(outputTokensPerSecond)
      ? { outputTokensPerSecond }
      : {}),
    updatedAt: input.updatedAt,
  };
}

export const readAntigravityLatestStepTokenUsage = Effect.fn(
  "AntigravityStepUsage.readLatestStepTokenUsage",
)(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly contextUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly minTimestampMs?: number;
  readonly updatedAt: string;
}) {
  if (!NATIVE_SESSION_ID.test(input.sessionId)) return undefined;
  const dbPath = NodePath.join(
    input.profileDirectory,
    "antigravity-acp",
    "conversations",
    `${input.sessionId}.db`,
  );
  const metadata = yield* Effect.tryPromise({
    try: async () => {
      const stat = await NodeFSP.lstat(dbPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
      const database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = database
          .prepare(
            `SELECT metadata FROM steps
             WHERE step_type = ? AND metadata IS NOT NULL
             ORDER BY idx DESC LIMIT 1`,
          )
          .get(PLANNER_RESPONSE_STEP_TYPE) as { readonly metadata?: unknown } | undefined;
        return row?.metadata instanceof Uint8Array ? new Uint8Array(row.metadata) : undefined;
      } finally {
        database.close();
      }
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (metadata === undefined) return undefined;
  return parseAntigravityStepTokenUsage({
    metadata,
    contextUsage: input.contextUsage,
    ...(input.minTimestampMs === undefined ? {} : { minTimestampMs: input.minTimestampMs }),
    updatedAt: input.updatedAt,
  });
});
