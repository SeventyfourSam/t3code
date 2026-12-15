// oxlint-disable effecttsgo/node-builtin-import -- exercises the native transcript's exact bytes in a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { deleteClaudeHistory, rewindClaudeTranscript } from "../ClaudeSessionHistory.ts";

it("rewinds a native Claude transcript at an exact UTF-8 boundary and can replay the operation", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-rewind-"));
  const sessionId = "97c57b41-a667-4f44-a886-33807a4c5770";
  try {
    const directory = NodePath.join(home, "projects", "workspace");
    await NodeFSP.mkdir(directory, { recursive: true });
    const file = NodePath.join(directory, sessionId + ".jsonl");
    const kept =
      JSON.stringify({ sessionId, type: "assistant", uuid: "answer", text: "中文🙂" }) + "\r\n";
    const full =
      kept + JSON.stringify({ sessionId, type: "user", uuid: "next", text: "discard" }) + "\n";
    await NodeFSP.writeFile(file, full);
    await expect(deleteClaudeHistory(home, sessionId, async () => {})).rejects.toThrow("in place");
    await expect(rewindClaudeTranscript(home, sessionId, "unknown")).rejects.toThrow("uniquely");
    expect(await NodeFSP.readFile(file, "utf8")).toBe(full);
    await rewindClaudeTranscript(home, sessionId, "answer");
    await rewindClaudeTranscript(home, sessionId, "answer");
    expect(await NodeFSP.readFile(file, "utf8")).toBe(kept);
  } finally {
    await NodeFSP.rm(home, { recursive: true });
  }
});
