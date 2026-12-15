// oxlint-disable effecttsgo/node-builtin-import -- byte offsets, file identity and writes use the same open descriptor.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const sessionIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

async function matchingPaths(home: string, sessionId: string, subdirectory = false) {
  if (!sessionIdPattern.test(sessionId)) throw new Error("Invalid Claude session ID.");
  const projects = await NodeFSP.realpath(NodePath.join(home, "projects"));
  const found: string[] = [];
  for (const entry of await NodeFSP.readdir(projects, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const file = NodePath.join(
      projects,
      entry.name,
      subdirectory ? sessionId : sessionId + ".jsonl",
    );
    const info = await NodeFSP.lstat(file).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!info) continue;
    if (
      (subdirectory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
      (await NodeFSP.realpath(file)) !== file
    )
      throw new Error("Unverified Claude session transcript.");
    found.push(file);
  }
  if (found.length > 1) throw new Error("Multiple Claude transcripts claim this session ID.");
  return found[0];
}

export async function readClaudeTranscriptTimes(home: string, sessionId: string) {
  const file = await matchingPaths(home, sessionId);
  const times = new Map<string, string>();
  if (file) {
    const handle = await NodeFSP.open(file, "r");
    try {
      for await (const line of handle.readLines()) {
        if (!line.trim()) continue;
        const row = JSON.parse(line) as { uuid?: string; timestamp?: string; sessionId?: string };
        if (
          row.sessionId === sessionId &&
          typeof row.uuid === "string" &&
          typeof row.timestamp === "string"
        )
          times.set(row.uuid, row.timestamp);
      }
    } finally {
      await handle.close();
    }
  }
  return { file, times, missing: !file && !(await matchingPaths(home, sessionId, true)) };
}

export async function deleteClaudeHistory(
  home: string,
  sessionId: string,
  remove: (id: string) => Promise<void>,
) {
  const transcript = await matchingPaths(home, sessionId);
  const directory = await matchingPaths(home, sessionId, true);
  if (transcript && directory && NodePath.dirname(transcript) !== NodePath.dirname(directory))
    throw new Error("Claude transcript and subagents belong to different projects.");
  if (transcript) await remove(sessionId);
  if (await matchingPaths(home, sessionId))
    throw new Error("The Claude SDK left the session transcript in place.");
  // The SDK deletes the transcript first and may fail before removing its subagents.
  if (directory) {
    const leftover = await matchingPaths(home, sessionId, true);
    if (leftover === directory) await NodeFSP.rm(leftover, { recursive: true });
  }
}

/** The SDK's resumeSessionAt only selects the next prompt's parent; the CLI still sees its old tail. */
export async function rewindClaudeTranscript(home: string, sessionId: string, boundary: string) {
  const file = await matchingPaths(home, sessionId);
  if (!file) throw new Error("Claude session transcript is missing.");
  const handle = await NodeFSP.open(file, "r+");
  try {
    const before = await handle.stat({ bigint: true });
    let offset = 0;
    let kept = 0;
    let matches = 0;
    // Keep byte offsets from the original stream, including CRLF and multi-byte UTF-8.
    let buffers: Buffer[] = [];
    const record = (end: number) => {
      const bytes = Buffer.concat(buffers);
      buffers = [];
      if (!bytes.length) return;
      const line = JSON.parse(bytes.toString("utf8")) as {
        uuid?: string;
        sessionId?: string;
        type?: string;
      };
      if (line.uuid !== boundary || line.type !== "assistant") return;
      if (line.sessionId !== sessionId)
        throw new Error("Claude rewind boundary belongs to a different session.");
      matches++;
      kept = end;
    };
    while (true) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await handle.read(chunk);
      if (bytesRead === 0) break;
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        buffers.push(data.subarray(start, end));
        record(offset + end + 1);
        start = end + 1;
      }
      if (start < data.length) buffers.push(data.subarray(start));
      offset += data.length;
    }
    if (buffers.length) record(offset);
    if (matches !== 1) throw new Error("Claude rewind boundary could not be identified uniquely.");
    const after = await NodeFSP.stat(file, { bigint: true });
    if (
      before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs ||
      before.size !== after.size ||
      before.size !== BigInt(offset)
    )
      throw new Error("Claude transcript changed during rewind.");
    if (kept < offset) {
      await handle.truncate(kept);
      await handle.sync();
    }
  } finally {
    await handle.close();
  }
}

export async function deleteClaudeHistoryWorker(
  sessionId: string,
  remove: (sessionId: string) => Promise<void>,
): Promise<void> {
  const home = process.env.CLAUDE_CONFIG_DIR;
  if (!home) throw new Error("Claude history worker requires a configured profile.");
  await deleteClaudeHistory(home, sessionId, remove);
  process.stdout.write("null");
}
