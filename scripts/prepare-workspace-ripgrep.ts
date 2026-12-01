#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

const prepare = Effect.fn("prepareWorkspaceRipgrep")(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return;
  const arch = yield* HostProcess.Architecture;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const modules = yield* path.fromFileUrl(new URL("../node_modules/", import.meta.url));
  const native = `@cursor/sdk-win32-${arch}/bin/rg.exe`;
  if (!(yield* fs.exists(path.join(modules, native)))) return;

  // Windows and WSL share node_modules. Both Cursor platform packages publish the same bin name.
  const bin = path.join(modules, ".bin");
  yield* fs.writeFileString(
    path.join(bin, "rg.cmd"),
    `@"%~dp0..\\${native.replaceAll("/", "\\")}" %*\r\n`,
  );
  yield* fs.writeFileString(
    path.join(bin, "rg.ps1"),
    `$rg = "$PSScriptRoot/../${native}"
if ($MyInvocation.ExpectingInput) { $input | & $rg @args } else { & $rg @args }
exit $LASTEXITCODE
`,
  );
  yield* fs.writeFileString(
    path.join(bin, "rg"),
    `#!/bin/sh
case "$(uname -s)" in
  Linux)
    case "$(uname -m)" in
      x86_64) arch=x64 ;;
      aarch64|arm64) arch=arm64 ;;
      *) echo "Unsupported ripgrep architecture" >&2; exit 1 ;;
    esac
    binary="@cursor/sdk-linux-$arch/bin/rg" ;;
  *) binary="${native}" ;;
esac
exec "$(dirname "$0")/../$binary" "$@"
`,
  );
});

if (import.meta.main) {
  Command.run(
    Command.make("prepare-workspace-ripgrep", {}, () => prepare()),
    { version: "0.0.0" },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
