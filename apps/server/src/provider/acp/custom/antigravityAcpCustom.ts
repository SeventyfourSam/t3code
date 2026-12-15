// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads local Antigravity SQLite/pb files inside synchronous helpers.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins local Antigravity profile paths inside synchronous helpers.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";

import { antigravityManagedPath } from "../AntigravityProfilePaths.ts";
import {
  decodeSessionMetadata,
  isNativeSessionId,
  readDatabaseWorkspacePaths,
} from "../AntigravitySessionFiles.ts";

const UNRANGED_READ_TRIGGER_LINES = 250;
const UNRANGED_READ_RETURN_LINES = 200;
const UNRANGED_READ_MAX_BYTES = 16_384;
const DEFAULT_AGENT_BULK_LIMIT = 600;
const utf8Encoder = new TextEncoder();

export function maybeTruncateUnrangedRead(
  text: string,
  line: number | undefined,
  limit: number | undefined,
): string | undefined {
  const isUnrangedOrBulkDefault =
    (line === undefined && limit === undefined) ||
    ((line === undefined || line === 1) &&
      limit !== undefined &&
      limit >= DEFAULT_AGENT_BULK_LIMIT);
  if (!isUnrangedOrBulkDefault) return undefined;
  const lines = text.split("\n");
  if (
    lines.length <= UNRANGED_READ_TRIGGER_LINES &&
    utf8Encoder.encode(text).byteLength <= UNRANGED_READ_MAX_BYTES
  ) {
    return text;
  }
  const kept: Array<string> = [];
  let bytes = 0;
  for (const entry of lines.slice(0, UNRANGED_READ_RETURN_LINES)) {
    const entryBytes = utf8Encoder.encode(kept.length === 0 ? entry : `\n${entry}`).byteLength;
    if (kept.length > 0 && bytes + entryBytes > UNRANGED_READ_MAX_BYTES) break;
    if (kept.length === 0 && entryBytes > UNRANGED_READ_MAX_BYTES) {
      kept.push(entry.slice(0, UNRANGED_READ_MAX_BYTES));
      break;
    }
    kept.push(entry);
    bytes += entryBytes;
  }
  return `${kept.join("\n")}\n[Truncated at line ${kept.length} of ${lines.length}. Use \`rg -n\` to locate symbols, then pass StartLine/EndLine.]`;
}

/** The CLI's conversations clean command only addresses antigravity-cli, even for a custom GEMINI_HOME. */
export async function deleteAntigravityHistory(
  profileDirectory: string,
  cwd: string,
  sessionId: string,
) {
  if (!isNativeSessionId(sessionId)) throw new Error("Invalid Antigravity session ID.");
  const root = await NodeFSP.realpath(profileDirectory);
  const checked = async (segments: string[], kind: "file" | "directory") => {
    const target = NodePath.join(root, ...segments);
    try {
      await NodeFSP.lstat(target);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw cause;
    }
    const canonical = await antigravityManagedPath(root, segments, kind);
    if (!canonical || (kind === "file" && canonical.info.nlink !== 1)) {
      throw new Error("Unexpected Antigravity session path: " + target);
    }
    return canonical.path;
  };
  const base = ["antigravity-acp", "conversations"];
  const db = await checked([...base, sessionId + ".db"], "file");
  const meta = await checked([...base, sessionId + ".meta"], "file");
  const journals = () =>
    Promise.all(
      [".db-wal", ".db-shm", ".db-journal"].map((suffix) =>
        checked([...base, sessionId + suffix], "file"),
      ),
    );
  const annotation = await checked(
    ["antigravity-acp", "annotations", sessionId + ".pbtxt"],
    "file",
  );
  const brain = await checked(["antigravity-acp", "brain", sessionId], "directory");
  const initialJournals = await journals();
  if (!db && !meta && !brain && !annotation && initialJournals.every((entry) => !entry)) return;
  const metadataPaths = meta
    ? [(await Effect.runPromise(decodeSessionMetadata(await NodeFSP.readFile(meta, "utf8")))).cwd]
    : [];
  const databasePaths = db ? await readDatabaseWorkspacePaths(root, sessionId) : [];
  if (!databasePaths) throw new Error("Cannot verify the workspace of the Antigravity session.");
  const paths = [...metadataPaths, ...databasePaths];
  const key = (value: string) => NodeFSP.realpath(value).catch(() => NodePath.resolve(value));
  const owned = await key(cwd);
  if (
    !paths.length ||
    (await Promise.all(paths.map(key))).some((value) => NodePath.relative(owned, value) !== "")
  ) {
    throw new Error("Cannot verify the workspace of the Antigravity session.");
  }
  // Let SQLite flush its own journal and reject active writers before touching any sidecars.
  if (db) {
    const connection = new NodeSqlite.DatabaseSync(db);
    try {
      connection.exec(
        "PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT",
      );
    } finally {
      connection.close();
    }
  }
  if ((await journals()).some(Boolean)) {
    throw new Error("Antigravity session still has a SQLite journal.");
  }
  if (brain) await NodeFSP.rm(brain, { recursive: true });
  if (annotation) await NodeFSP.unlink(annotation);
  if (db) await NodeFSP.unlink(db);
  if (meta) await NodeFSP.unlink(meta);
}
