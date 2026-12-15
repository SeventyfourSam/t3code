// oxlint-disable effecttsgo/node-builtin-import -- Reads local Antigravity SQLite/pb files inside synchronous helpers.

/**
 * Antigravity ACP customizations: unranged large-file read truncation and workspace-verified native session deletion.
 * Hooked from `provider/acp/AntigravityClientFiles.ts` (`maybeTruncateUnrangedRead`) and `antigravityQuotaDriver.ts` (`deleteAntigravityHistory`).
 * Operates directly on `<profileDir>/antigravity-acp/{conversations,annotations,brain}` with symlink/hardlink and exclusive SQLite lock checks.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";

import { antigravityManagedPath } from "../AntigravityProfilePaths.ts";
import {
  decodeSessionMetadata,
  isNativeSessionId,
  readDatabaseWorkspacePaths,
} from "../AntigravitySessionFiles.ts";

const utf8 = new TextEncoder();

// Cap unranged (or `line<=1, limit>=600`) reads over 250 lines / 16 KB to 200 lines / 16 KB so agents switch to targeted `rg` ranges.
export function maybeTruncateUnrangedRead(
  text: string,
  line: number | undefined,
  limit: number | undefined,
) {
  if (!(
    (line === undefined && limit === undefined) ||
    ((line === undefined || line === 1) && limit !== undefined && limit >= 600)
  ))
    return undefined;
  const lines = text.split("\n");
  if (lines.length <= 250 && utf8.encode(text).byteLength <= 16_384) return text;
  const kept: string[] = [];
  let bytes = 0;
  for (const entry of lines.slice(0, 200)) {
    const n = utf8.encode(kept.length ? `\n${entry}` : entry).byteLength;
    if (kept.length && bytes + n > 16_384) break;
    if (!kept.length && n > 16_384) {
      kept.push(entry.slice(0, 16_384));
      break;
    }
    kept.push(entry);
    bytes += n;
  }
  return `${kept.join("\n")}\n[Truncated at line ${kept.length} of ${lines.length}. Use \`rg -n\` to locate symbols, then pass StartLine/EndLine.]`;
}

/** The CLI's conversations clean command only addresses antigravity-cli, even for a custom GEMINI_HOME. */
export async function deleteAntigravityHistory(profileDir: string, cwd: string, sid: string) {
  if (!isNativeSessionId(sid)) throw new Error("Invalid Antigravity session ID.");
  const root = await NodeFSP.realpath(profileDir);
  const checked = async (segs: string[], kind: "file" | "directory") => {
    const target = NodePath.join(root, ...segs);
    try {
      await NodeFSP.lstat(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    const canon = await antigravityManagedPath(root, segs, kind);
    if (!canon || (kind === "file" && canon.info.nlink !== 1))
      throw new Error(`Unexpected Antigravity session path: ${target}`);
    return canon.path;
  };
  const conv = ["antigravity-acp", "conversations"];
  const [db, meta, ann, brain] = await Promise.all([
    checked([...conv, `${sid}.db`], "file"),
    checked([...conv, `${sid}.meta`], "file"),
    checked(["antigravity-acp", "annotations", `${sid}.pbtxt`], "file"),
    checked(["antigravity-acp", "brain", sid], "directory"),
  ]);
  const journals = () =>
    Promise.all(
      [".db-wal", ".db-shm", ".db-journal"].map((s) => checked([...conv, sid + s], "file")),
    );
  if (!db && !meta && !brain && !ann && (await journals()).every((e) => !e)) return;
  const metaPaths = meta
    ? [(await Effect.runPromise(decodeSessionMetadata(await NodeFSP.readFile(meta, "utf8")))).cwd]
    : [];
  const dbPaths = db ? await readDatabaseWorkspacePaths(root, sid) : [];
  if (!dbPaths) throw new Error("Cannot verify the workspace of the Antigravity session.");
  const paths = [...metaPaths, ...dbPaths];
  const key = (v: string) => NodeFSP.realpath(v).catch(() => NodePath.resolve(v));
  // Require every workspace path recorded in `.meta` and `.db` to resolve to `cwd` before deleting any session artifact.
  const owned = await key(cwd);
  if (
    !paths.length ||
    (await Promise.all(paths.map(key))).some((v) => NodePath.relative(owned, v) !== "")
  )
    throw new Error("Cannot verify the workspace of the Antigravity session.");
  // Let SQLite flush its own journal and reject active writers before touching any sidecars.
  if (db) {
    const conn = new NodeSqlite.DatabaseSync(db);
    try {
      conn.exec(
        "PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT",
      );
    } finally {
      conn.close();
    }
  }
  if ((await journals()).some(Boolean))
    throw new Error("Antigravity session still has a SQLite journal.");
  if (brain) await NodeFSP.rm(brain, { recursive: true });
  for (const f of [ann, db, meta]) if (f) await NodeFSP.unlink(f);
}
