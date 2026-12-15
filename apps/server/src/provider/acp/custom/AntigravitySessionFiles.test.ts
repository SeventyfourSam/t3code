import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { deleteAntigravityHistory } from "./antigravityAcpCustom.ts";

const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const protoField = (number: number, value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());

const makeNativeSessionFixture = Effect.fn("makeNativeSessionFixture")(function* (
  workspacePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" });
  const profileDirectory = path.join(root, "profile");
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  const conversations = path.join(acpDirectory, "conversations");
  const annotations = path.join(acpDirectory, "annotations");
  const brain = path.join(acpDirectory, "brain", SESSION_ID);
  const base = path.join(conversations, SESSION_ID);
  const annotationFile = path.join(annotations, `${SESSION_ID}.pbtxt`);

  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.makeDirectory(annotations, { recursive: true });
  yield* fs.makeDirectory(brain, { recursive: true });

  const uri = NodeURL.pathToFileURL(workspacePath).href;
  const blob = proto(
    protoField(1, proto(protoField(1, uri))),
    protoField(6, SESSION_ID),
    protoField(7, uri),
  );
  const database = new NodeSqlite.DatabaseSync(`${base}.db`);
  try {
    database.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
    database
      .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)")
      .run("main", blob);
  } finally {
    database.close();
  }
  yield* fs.writeFileString(path.join(brain, "output.txt"), "artifact");
  yield* fs.writeFileString(annotationFile, "annotation");

  return { root, profileDirectory, base, brain, annotationFile };
});

it.layer(NodeServices.layer)("deleteAntigravityHistory", (it) => {
  it.effect(
    "deletes only a matching persistent session, including its artifacts, and tolerates a retry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-owned-" });
        const fixture = yield* makeNativeSessionFixture(cwd);
        yield* Effect.promise(() =>
          expect(
            deleteAntigravityHistory(fixture.profileDirectory, fixture.root, SESSION_ID),
          ).rejects.toThrow("workspace"),
        );
        expect(yield* fs.exists(fixture.base + ".db")).toBe(true);
        const writer = new NodeSqlite.DatabaseSync(fixture.base + ".db");
        try {
          writer.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
          yield* Effect.promise(() =>
            expect(
              deleteAntigravityHistory(fixture.profileDirectory, cwd, SESSION_ID),
            ).rejects.toThrow(),
          );
          expect(yield* fs.exists(fixture.brain)).toBe(true);
        } finally {
          writer.close();
        }
        yield* Effect.promise(() =>
          deleteAntigravityHistory(fixture.profileDirectory, cwd, SESSION_ID),
        );
        yield* Effect.promise(() =>
          deleteAntigravityHistory(fixture.profileDirectory, cwd, SESSION_ID),
        );
        for (const path of [fixture.base + ".db", fixture.brain, fixture.annotationFile])
          expect(yield* fs.exists(path)).toBe(false);
      }),
  );
});
