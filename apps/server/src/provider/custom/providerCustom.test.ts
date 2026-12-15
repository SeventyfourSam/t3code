// oxlint-disable effecttsgo/node-builtin-import -- Exercises SQLite/file-based native history fixtures in disposable temp dirs.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { matchesAntigravityQuota } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";

import { readAntigravityClientTextFile } from "../acp/AntigravityClientFiles.ts";
import { deleteAntigravityHistory } from "../acp/custom/antigravityAcpCustom.ts";
import { antigravityQuotaWindows, readAntigravityQuota } from "../antigravityQuota.ts";
import { deleteClaudeHistory, rewindClaudeTranscript } from "../ClaudeSessionHistory.ts";
import { readAntigravityLatestStepTokenUsage } from "./antigravityStepUsage.ts";

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let n = BigInt(value);
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}
const pbVarint = (f: number, v: number) => Buffer.concat([varint(f * 8), varint(v)]);
const pbBytes = (f: number, v: string | Uint8Array) => {
  const buf = typeof v === "string" ? Buffer.from(v, "utf8") : v;
  return Buffer.concat([varint(f * 8 + 2), varint(buf.length), buf]);
};
const pbTs = (s: number, ns = 0) =>
  Buffer.concat([pbVarint(1, s), ...(ns > 0 ? [pbVarint(2, ns)] : [])]);
const withSqlite = (file: string, fn: (db: NodeSqlite.DatabaseSync) => void) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    fn(db);
  } finally {
    db.close();
  }
};

describe("antigravityQuota", () => {
  it.effect(
    "reads keyring quotas with the read-only CLI command when the instance has no token file",
    () =>
      Effect.gen(function* () {
        const cli = Effect.succeed(
          JSON.stringify({
            status: "SUCCESS",
            num_turns: 0,
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini",
                    buckets: [
                      {
                        id: "gemini-weekly",
                        remaining_fraction: 0.75,
                        reset_time: "2030-01-01T00:00:00Z",
                      },
                    ],
                  },
                  {
                    name: "Claude and GPT models",
                    buckets: [
                      { id: "3p-5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
                    ],
                  },
                ],
              },
            },
          }),
        );
        const read = (version: string, output: Effect.Effect<string>) =>
          readAntigravityQuota(
            "missing",
            Effect.die("no file to renew"),
            Effect.succeed(version),
            output,
          ).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
            ),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected HTTP request")),
            ),
          );
        const res = yield* read("1.5.21", cli);
        expect(
          res.windows.map(({ id, usedPercent, resetsAt }) => [id, usedPercent, resetsAt]),
        ).toEqual([
          ["3p-5h", 0, undefined],
          ["gemini-weekly", 25, "2030-01-01T00:00:00Z"],
        ]);
        expect((yield* read("1.1.10", Effect.die("unsupported CLI"))).unavailable?.reason).toBe(
          "probeFailed",
        );
        expect(
          (yield* read("1.5.21", Effect.succeed('{"status":"ERROR"}'))).unavailable?.reason,
        ).toBe("probeFailed");
      }),
  );

  it("preserves separate Google and third-party allowances, including zero and unknown balances", () => {
    const windows = antigravityQuotaWindows({
      groups: [
        {
          displayName: "Gemini",
          buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0, resetTime: "2030-01-01T12:00:00Z" },
            { bucketId: "gemini-weekly", remainingFraction: 0.75 },
          ],
        },
        {
          displayName: "Third-party",
          buckets: [
            { bucketId: "3p-5h", remainingFraction: 1 },
            { bucketId: "3p-weekly" },
            { bucketId: "other", remainingFraction: 0.5 },
          ],
        },
      ],
    });
    expect(windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
      ["gemini-5h", 100],
      ["gemini-weekly", 25],
      ["3p-5h", 0],
    ]);
    expect(windows[0]?.resetsAt).toBe("2030-01-01T12:00:00Z");
    expect(
      windows.filter(({ id }) => matchesAntigravityQuota(id, "claude-opus-4-6")).map((w) => w.id),
    ).toEqual(["3p-5h"]);
    expect(
      windows.filter(({ id }) => matchesAntigravityQuota(id, "gemini-3-pro")).map((w) => w.id),
    ).toEqual(["gemini-5h", "gemini-weekly"]);
  });

  it.effect(
    "sends the CLI version required for Gemini and never publishes a versionless partial response",
    () =>
      Effect.gen(function* () {
        const [agents, urls]: [string[], string[]] = [[], []];
        const http = HttpClient.make((req) =>
          Effect.sync(() => {
            urls.push(req.url);
            const agent = req.headers["user-agent"] ?? "";
            agents.push(agent);
            const groups = ["3p", ...(agent === "antigravity/cli/1.5.20" ? ["gemini"] : [])].map(
              (id) => ({
                displayName: id,
                buckets: ["5h", "weekly"].map((w) => ({
                  bucketId: `${id}-${w}`,
                  remainingFraction: 1,
                })),
              }),
            );
            return HttpClientResponse.fromWeb(req, Response.json({ groups }));
          }),
        );
        const cred = FileSystem.makeNoop({
          exists: () => Effect.succeed(true),
          readFileString: () =>
            Effect.succeed('{"token":{"access_token":"fixture","expiry":"2099-01-01T00:00:00Z"}}'),
        });
        const read = (version: string | null) =>
          readAntigravityQuota(
            "fixture",
            Effect.die("unnecessary renewal"),
            Effect.succeed(version),
            Effect.die("file login only"),
          ).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.provideService(FileSystem.FileSystem, cred),
          );
        expect((yield* read(null)).unavailable?.reason).toBe("probeFailed");
        expect((yield* read("1.5.20")).windows.map((w) => w.id)).toEqual([
          "3p-5h",
          "gemini-5h",
          "3p-weekly",
          "gemini-weekly",
        ]);
        expect(agents).toEqual(["antigravity/cli/1.5.20"]);
        expect(urls).toEqual([
          "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        ]);
      }),
  );
});

it.layer(NodeServices.layer)("provider custom files & step usage", (it) => {
  const usageBlock = Buffer.concat([
    pbVarint(2, 5_000),
    pbVarint(3, 1_000),
    pbVarint(5, 95_000),
    pbVarint(9, 400),
    pbVarint(10, 600),
  ]);
  const writeStepDb = Effect.fnUntraced(function* (sid: string, metadata: Buffer) {
    const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
    const dir = yield* fs.makeTempDirectoryScoped();
    const conv = path.join(dir, "antigravity-acp", "conversations");
    yield* fs.makeDirectory(conv, { recursive: true });
    withSqlite(path.join(conv, `${sid}.db`), (db) => {
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
      db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)").run(
        1,
        15,
        metadata,
      );
    });
    return dir;
  });
  const readStep = (
    profileDirectory: string,
    sessionId: string,
    minTimestampMs = 1_796_216_398_000,
    updatedAt = "2026-12-02T13:00:10.000Z",
  ) =>
    readAntigravityLatestStepTokenUsage({
      profileDirectory,
      sessionId,
      contextUsage: { usedTokens: 101_000, maxTokens: 1_048_576 },
      minTimestampMs,
      updatedAt,
    });

  it.effect("reads live cache hit rate and per-step output token speed from the session log", () =>
    Effect.gen(function* () {
      const sid = "9fc9995a-c007-4143-84e4-466872a16e6a";
      const dir = yield* writeStepDb(
        sid,
        Buffer.concat([
          pbBytes(1, pbTs(1_796_216_400)),
          pbBytes(8, pbTs(1_796_216_410)),
          pbBytes(9, usageBlock),
        ]),
      );
      assert.deepEqual(yield* readStep(dir, sid), {
        usedTokens: 101_000,
        maxTokens: 1_048_576,
        inputTokens: 100_000,
        cachedInputTokens: 95_000,
        outputTokens: 1_000,
        reasoningOutputTokens: 400,
        outputTokensPerSecond: 100,
        updatedAt: "2026-12-02T13:00:10.000Z",
      });
      assert.isUndefined(yield* readStep(dir, sid, 1_796_216_420_000, "2026-12-02T13:00:20.000Z"));
    }),
  );

  it.effect("excludes TTFT using metadata field 6 when computing output token speed", () =>
    Effect.gen(function* () {
      const sid = "9fc9995a-c007-4143-84e4-466872a16e6b";
      const dir = yield* writeStepDb(
        sid,
        Buffer.concat([
          pbBytes(1, pbTs(1_796_216_400)),
          pbBytes(6, pbTs(1_796_216_406)),
          pbBytes(8, pbTs(1_796_216_410)),
          pbBytes(9, usageBlock),
        ]),
      );
      assert.equal((yield* readStep(dir, sid))?.outputTokensPerSecond, 250);
    }),
  );

  it.effect(
    "deletes only a matching persistent Antigravity session, including its artifacts, and tolerates a retry",
    () =>
      Effect.gen(function* () {
        const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
        const sid = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
        const [cwd, root] = [
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-owned-" }),
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" }),
        ];
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const [conv, ann, brain] = [
          path.join(acpDir, "conversations"),
          path.join(acpDir, "annotations"),
          path.join(acpDir, "brain", sid),
        ];
        for (const d of [conv, ann, brain]) yield* fs.makeDirectory(d, { recursive: true });
        const [dbFile, annFile, uri] = [
          path.join(conv, `${sid}.db`),
          path.join(ann, `${sid}.pbtxt`),
          NodeURL.pathToFileURL(cwd).href,
        ];
        withSqlite(dbFile, (db) => {
          db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
          db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)").run(
            "main",
            Buffer.concat([pbBytes(1, pbBytes(1, uri)), pbBytes(6, sid), pbBytes(7, uri)]),
          );
        });
        yield* fs.writeFileString(path.join(brain, "output.txt"), "artifact");
        yield* fs.writeFileString(annFile, "annotation");

        yield* Effect.promise(() =>
          expect(deleteAntigravityHistory(profileDir, root, sid)).rejects.toThrow("workspace"),
        );
        expect(yield* fs.exists(dbFile)).toBe(true);
        const writer = new NodeSqlite.DatabaseSync(dbFile);
        try {
          writer.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
          yield* Effect.promise(() =>
            expect(deleteAntigravityHistory(profileDir, cwd, sid)).rejects.toThrow(),
          );
          expect(yield* fs.exists(brain)).toBe(true);
        } finally {
          writer.close();
        }
        yield* Effect.promise(() => deleteAntigravityHistory(profileDir, cwd, sid));
        yield* Effect.promise(() => deleteAntigravityHistory(profileDir, cwd, sid));
        for (const p of [dbFile, brain, annFile]) expect(yield* fs.exists(p)).toBe(false);
      }),
  );

  it.effect(
    "keeps small files intact and truncates unranged or bulk-default reads of large files",
    () =>
      Effect.gen(function* () {
        const [fileSystem, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-client-files-" });
        const [smallPath, largePath] = [path.join(dir, "small.ts"), path.join(dir, "large.ts")];
        const smallText = Array.from(
          { length: 40 },
          (_, i) => `const line${i + 1} = ${i + 1};`,
        ).join("\n");
        yield* fileSystem.writeFileString(smallPath, smallText);
        yield* fileSystem.writeFileString(
          largePath,
          Array.from({ length: 400 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n"),
        );
        const read = (file: string, extra?: { line?: number; limit?: number }) =>
          readAntigravityClientTextFile({
            fileSystem,
            path,
            allowedRoots: [dir],
            request: { sessionId: "s1", path: file, ...extra },
          });

        expect((yield* read(smallPath)).content).toBe(smallText);
        const unranged = (yield* read(largePath)).content;
        for (const s of ["export const v200 = 200;", "[Truncated at line 200 of 400.", "rg -n"])
          expect(unranged).toContain(s);
        expect(unranged).not.toContain("export const v201 = 201;");
        expect((yield* read(largePath, { line: 1, limit: 800 })).content).toContain(
          "[Truncated at line 200 of 400.",
        );
        const slice = (yield* read(largePath, { line: 251, limit: 50 })).content;
        expect(slice).toContain("export const v251 = 251;");
        expect(slice).toContain("export const v300 = 300;");
        expect(slice).not.toContain("[Truncated");
      }),
  );
});

it("rewinds a native Claude transcript at an exact UTF-8 boundary and can replay the operation", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-rewind-"));
  const sid = "97c57b41-a667-4f44-a886-33807a4c5770";
  try {
    const dir = NodePath.join(home, "projects", "workspace");
    await NodeFSP.mkdir(dir, { recursive: true });
    const file = NodePath.join(dir, `${sid}.jsonl`);
    const kept = `${JSON.stringify({ sessionId: sid, type: "assistant", uuid: "answer", text: "中文🙂" })}\r\n`;
    const full = `${kept}${JSON.stringify({ sessionId: sid, type: "user", uuid: "next", text: "discard" })}\n`;
    await NodeFSP.writeFile(file, full);
    await expect(deleteClaudeHistory(home, sid, async () => {})).rejects.toThrow("in place");
    await expect(rewindClaudeTranscript(home, sid, "unknown")).rejects.toThrow("uniquely");
    expect(await NodeFSP.readFile(file, "utf8")).toBe(full);
    await rewindClaudeTranscript(home, sid, "answer");
    await rewindClaudeTranscript(home, sid, "answer");
    expect(await NodeFSP.readFile(file, "utf8")).toBe(kept);
  } finally {
    await NodeFSP.rm(home, { recursive: true });
  }
});
