#!/usr/bin/env node

/**
 * Root `prepare` hook (`package.json`) that repairs `node_modules/.bin/rg*` shims on Windows using
 * the vendored `@cursor/sdk-*` ripgrep binaries so both Windows shells and WSL share one workspace
 * install without clobbering each other's native executable.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const prepare = Effect.fn("prepareWorkspaceRipgrep")(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return;
  const [arch, fs, path] = yield* Effect.all([
    HostProcess.Architecture,
    FileSystem.FileSystem,
    Path.Path,
  ]);
  const modules = yield* path.fromFileUrl(new URL("../node_modules/", import.meta.url));
  const native = `@cursor/sdk-win32-${arch}/bin/rg.exe`;
  if (!(yield* fs.exists(path.join(modules, native)))) return;
  const bin = path.join(modules, ".bin");
  // Windows and WSL share node_modules; rewrite shims so each platform invokes its own binary.
  const shims: ReadonlyArray<readonly [string, string]> = [
    ["rg.cmd", `@"%~dp0..\\${native.replaceAll("/", "\\")}" %*\r\n`],
    [
      "rg.ps1",
      `$rg = "$PSScriptRoot/../${native}"\nif ($MyInvocation.ExpectingInput) { $input | & $rg @args } else { & $rg @args }\nexit $LASTEXITCODE\n`,
    ],
    [
      "rg",
      `#!/bin/sh\ncase "$(uname -s)" in\n  Linux)\n    case "$(uname -m)" in\n      x86_64) arch=x64 ;;\n      aarch64|arm64) arch=arm64 ;;\n      *) echo "Unsupported ripgrep architecture" >&2; exit 1 ;;\n    esac\n    binary="@cursor/sdk-linux-$arch/bin/rg" ;;\n  *) binary="${native}" ;;\nesac\nexec "$(dirname "$0")/../$binary" "$@"\n`,
    ],
  ];
  for (const [name, content] of shims) yield* fs.writeFileString(path.join(bin, name), content);
});

if (import.meta.main) prepare().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
