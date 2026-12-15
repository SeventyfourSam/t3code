// oxlint-disable effecttsgo/node-builtin-import -- SQLite step log reader requires sync lstat/path check before opening read-only DatabaseSync

/**
 * Reads the latest Antigravity conversation step (`step_type = 15`) protobuf blob from read-only SQLite for token/cache/speed metrics.
 * Called by `orchestration-v2/Adapters/custom/antigravityCustom.ts` after turn completion.
 * Opens `<profileDir>/antigravity-acp/conversations/<sessionId>.db` read-only after symlink validation; degrades silently to `undefined`.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";

const NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
type ProtoValue = number | bigint | Uint8Array;
type ProtoFields = Map<number, ProtoValue[]>;

// Minimal protobuf wire decoder retaining varints (wire 0) and length-delimited bytes (wire 2) while skipping fixed32/64 fields.
function decodeProto(bytes: Uint8Array): ProtoFields {
  let off = 0;
  const out: ProtoFields = new Map();
  const varint = () => {
    let val = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const b = bytes[off++];
      if (b === undefined || (shift === 63n && b > 1))
        throw new Error("Invalid Antigravity protobuf varint");
      val |= BigInt(b & 127) << shift;
      if (b < 128) return val > BigInt(Number.MAX_SAFE_INTEGER) ? val : Number(val);
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (off < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number" || tag < 8) throw new Error("Invalid protobuf field");
    const [num, wire] = [Math.floor(tag / 8), tag % 8];
    let val: ProtoValue;
    if (wire === 0) val = varint();
    else if (wire === 1 || wire === 5 || wire === 2) {
      const len = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof len !== "number" || len > bytes.length - off)
        throw new Error("Invalid protobuf field length");
      val = bytes.subarray(off, off + len);
      off += len;
      if (wire !== 2) continue;
    } else throw new Error("Unsupported protobuf wire type");
    const list = out.get(num) ?? [];
    list.push(val);
    out.set(num, list);
  }
  return out;
}

const pNum = (f: ProtoFields, k: number) => {
  const v = f.get(k)?.[0];
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
};
const pBytes = (f: ProtoFields, k: number) => {
  const v = f.get(k)?.[0];
  return v instanceof Uint8Array ? v : undefined;
};
const pTimeMs = (f: ProtoFields, k: number) => {
  const b = pBytes(f, k);
  if (!b) return undefined;
  const n = decodeProto(b);
  const s = pNum(n, 1);
  return s > 0 ? s * 1_000 + Math.floor(pNum(n, 2) / 1_000_000) : undefined;
};

// Root proto fields: 1=created, 6=firstChunk, 8=completed, 9=usage; usage fields: 2=input, 3=totalOut, 4=cacheWrite, 5=cachedIn, 9=reasoning, 10=textOut.
function parseStepUsage(
  metadata: Uint8Array,
  ctx: C.ThreadTokenUsageSnapshot | null | undefined,
  minTs: number | undefined,
  updatedAt: string,
): C.OrchestrationV2ProviderTurnTokenUsage | undefined {
  let root: ProtoFields;
  let usage: ProtoFields;
  try {
    root = decodeProto(metadata);
    const ub = pBytes(root, 9);
    if (!ub) return undefined;
    usage = decodeProto(ub);
  } catch {
    return undefined;
  }
  const [created, firstChunk] = [pTimeMs(root, 1), pTimeMs(root, 6)];
  const completed = pTimeMs(root, 8) ?? created;
  if (minTs !== undefined && completed !== undefined && completed < minTs) return undefined;
  const cached = pNum(usage, 5);
  const inputTokens = pNum(usage, 2) + pNum(usage, 4) + cached;
  const reasoning = pNum(usage, 9);
  const outputTokens = Math.max(pNum(usage, 3), reasoning + pNum(usage, 10));
  if (inputTokens <= 0 && outputTokens <= 0) return undefined;
  const start =
    firstChunk !== undefined &&
    completed !== undefined &&
    firstChunk < completed &&
    (created === undefined || firstChunk >= created)
      ? firstChunk
      : created;
  const dur =
    start !== undefined && completed !== undefined && completed > start
      ? completed - start
      : undefined;
  const speed = outputTokens > 0 && dur && dur > 0 ? (1_000 * outputTokens) / dur : undefined;
  const maxTokens = ctx?.maxTokens;
  return {
    usedTokens: Math.max(0, Math.trunc(ctx?.usedTokens ?? inputTokens + outputTokens)),
    ...(maxTokens != null ? { maxTokens: Math.max(0, Math.trunc(maxTokens)) } : {}),
    ...(inputTokens > 0 ? { inputTokens, cachedInputTokens: Math.min(cached, inputTokens) } : {}),
    ...(outputTokens > 0
      ? { outputTokens, reasoningOutputTokens: Math.min(outputTokens, reasoning) }
      : {}),
    ...(speed !== undefined && Number.isFinite(speed) ? { outputTokensPerSecond: speed } : {}),
    updatedAt,
  };
}

export const readAntigravityLatestStepTokenUsage = Effect.fn(
  "AntigravityStepUsage.readLatestStepTokenUsage",
)(function* (i: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly contextUsage: C.ThreadTokenUsageSnapshot | null | undefined;
  readonly minTimestampMs?: number;
  readonly updatedAt: string;
}) {
  if (!NATIVE_SESSION_ID.test(i.sessionId)) return undefined;
  const dbPath = NodePath.join(
    i.profileDirectory,
    "antigravity-acp",
    "conversations",
    `${i.sessionId}.db`,
  );
  const metadata = yield* Effect.tryPromise({
    try: async () => {
      const stat = await NodeFSP.lstat(dbPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
      const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare(
            "SELECT metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL ORDER BY idx DESC LIMIT 1",
          )
          .get() as { readonly metadata?: unknown } | undefined;
        return row?.metadata instanceof Uint8Array ? new Uint8Array(row.metadata) : undefined;
      } finally {
        db.close();
      }
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));
  return metadata
    ? parseStepUsage(metadata, i.contextUsage, i.minTimestampMs, i.updatedAt)
    : undefined;
});
