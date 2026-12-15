// oxlint-disable effecttsgo/node-builtin-import -- byte offsets, file identity and writes use the same open descriptor.

/**
 * Local filesystem helpers for Claude Code JSONL transcripts: timestamp scanning, safe deletion, and in-place rewind.
 * Called by `orchestration-v2/Adapters/ClaudeAdapter.ts`, `claudeNativeHistory.ts`, and `claudeHistoryWorker.ts`.
 * Enforces UUID session IDs, single-hardlink regular files, and canonical paths under `<CLAUDE_CONFIG_DIR>/projects`.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

// Rejects symlinks, multi-hardlink files, canonical-path mismatches, or duplicate session IDs across project dirs.
async function matchingPaths(home: string, sid: string, subdir = false) {
  if (!SESSION_ID.test(sid)) throw new Error("Invalid Claude session ID.");
  const projects = await NodeFSP.realpath(NodePath.join(home, "projects"));
  const found: string[] = [];
  for (const e of await NodeFSP.readdir(projects, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const file = NodePath.join(projects, e.name, subdir ? sid : `${sid}.jsonl`);
    const info = await NodeFSP.lstat(file).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw err;
    });
    if (!info) continue;
    if (
      (subdir ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
      (await NodeFSP.realpath(file)) !== file
    )
      throw new Error("Unverified Claude session transcript.");
    found.push(file);
  }
  if (found.length > 1) throw new Error("Multiple Claude transcripts claim this session ID.");
  return found[0];
}

export async function readClaudeTranscriptTimes(home: string, sid: string) {
  const file = await matchingPaths(home, sid);
  const times = new Map<string, string>();
  if (file) {
    const h = await NodeFSP.open(file, "r");
    try {
      for await (const line of h.readLines()) {
        if (!line.trim()) continue;
        const row = JSON.parse(line) as { uuid?: string; timestamp?: string; sessionId?: string };
        if (
          row.sessionId === sid &&
          typeof row.uuid === "string" &&
          typeof row.timestamp === "string"
        )
          times.set(row.uuid, row.timestamp);
      }
    } finally {
      await h.close();
    }
  }
  return { file, times, missing: !file && !(await matchingPaths(home, sid, true)) };
}

export async function deleteClaudeHistory(
  home: string,
  sid: string,
  remove: (id: string) => Promise<void>,
) {
  const [tr, dir] = [await matchingPaths(home, sid), await matchingPaths(home, sid, true)];
  if (tr && dir && NodePath.dirname(tr) !== NodePath.dirname(dir))
    throw new Error("Claude transcript and subagents belong to different projects.");
  if (tr) await remove(sid);
  if (await matchingPaths(home, sid))
    throw new Error("The Claude SDK left the session transcript in place.");
  // The SDK deletes the transcript first and may fail before removing its subagents.
  if (dir && (await matchingPaths(home, sid, true)) === dir)
    await NodeFSP.rm(dir, { recursive: true });
}

/** The SDK's resumeSessionAt only selects the next prompt's parent; the CLI still sees its old tail. */
export async function rewindClaudeTranscript(home: string, sid: string, boundary: string) {
  const file = await matchingPaths(home, sid);
  if (!file) throw new Error("Claude session transcript is missing.");
  const h = await NodeFSP.open(file, "r+");
  try {
    const before = await h.stat({ bigint: true });
    let [offset, kept, matches] = [0, 0, 0];
    // Keep byte offsets from the original stream, including CRLF and multi-byte UTF-8.
    let bufs: Buffer[] = [];
    const record = (end: number) => {
      const bytes = Buffer.concat(bufs);
      bufs = [];
      if (!bytes.length) return;
      const line = JSON.parse(bytes.toString("utf8")) as {
        uuid?: string;
        sessionId?: string;
        type?: string;
      };
      if (line.uuid !== boundary || line.type !== "assistant") return;
      if (line.sessionId !== sid)
        throw new Error("Claude rewind boundary belongs to a different session.");
      matches++;
      kept = end;
    };
    while (true) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await h.read(chunk);
      if (!bytesRead) break;
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        bufs.push(data.subarray(start, end));
        record(offset + end + 1);
        start = end + 1;
      }
      if (start < data.length) bufs.push(data.subarray(start));
      offset += data.length;
    }
    if (bufs.length) record(offset);
    if (matches !== 1) throw new Error("Claude rewind boundary could not be identified uniquely.");
    // Verify inode, mtime, and byte size are unchanged before truncating and fsyncing to detect concurrent writers.
    const after = await NodeFSP.stat(file, { bigint: true });
    if (
      before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs ||
      before.size !== after.size ||
      before.size !== BigInt(offset)
    )
      throw new Error("Claude transcript changed during rewind.");
    if (kept < offset) {
      await h.truncate(kept);
      await h.sync();
    }
  } finally {
    await h.close();
  }
}

export async function deleteClaudeHistoryWorker(
  sid: string,
  remove: (id: string) => Promise<void>,
) {
  const home = process.env.CLAUDE_CONFIG_DIR;
  if (!home) throw new Error("Claude history worker requires a configured profile.");
  await deleteClaudeHistory(home, sid, remove);
  process.stdout.write("null");
}
