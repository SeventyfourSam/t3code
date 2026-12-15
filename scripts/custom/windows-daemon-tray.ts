import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { ChildProcess } from "effect/process";

export const buildWindowsDaemonTrayCommand = Effect.fn("buildWindowsDaemonTrayCommand")(function* (
  repoRoot: string,
  stageResourcesDir: string,
) {
  const path = yield* Path.Path;
  const compiler =
    (yield* HostProcess.Platform) === "win32"
      ? path.join(
          (yield* HostProcess.Environment).SystemRoot ?? "C:\\Windows",
          "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
        )
      : "mcs";
  return ChildProcess.make(compiler, [
    "-nologo",
    "-target:winexe",
    "-optimize+",
    "-codepage:65001",
    "-r:System.Windows.Forms.dll",
    "-r:System.Drawing.dll",
    "-out:" + path.join(stageResourcesDir, "t3-daemon-tray.exe"),
    path.join(repoRoot, "native/windows-daemon-tray/Tray.cs"),
  ]);
});
