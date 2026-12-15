import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ManagedProjectFolders from "../ManagedProjectFolders.ts";
import { removeEmptyScratchFolder } from "./projectCustom.ts";

it.effect("removeEmptyScratchFolder deletes empty scratch children and keeps non-empty ones", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped();
    const scratchRoot = ManagedProjectFolders.scratchFolderRoot(baseDir, path);
    const emptyFolder = path.join(scratchRoot, "2026-12-05-empty-12345678");
    const nonEmptyFolder = path.join(scratchRoot, "2026-12-05-files-87654321");
    const outsideFolder = path.join(baseDir, "other", "worktree");

    yield* fileSystem.makeDirectory(emptyFolder, { recursive: true });
    yield* fileSystem.makeDirectory(nonEmptyFolder, { recursive: true });
    yield* fileSystem.writeFileString(path.join(nonEmptyFolder, "notes.txt"), "keep");
    yield* fileSystem.makeDirectory(outsideFolder, { recursive: true });

    const handledEmpty = yield* removeEmptyScratchFolder({
      baseDir,
      targetPath: emptyFolder,
    });
    assert.equal(handledEmpty, true);
    assert.equal(yield* fileSystem.exists(emptyFolder), false);

    const handledNonEmpty = yield* removeEmptyScratchFolder({
      baseDir,
      targetPath: nonEmptyFolder,
    });
    assert.equal(handledNonEmpty, true);
    assert.equal(yield* fileSystem.exists(nonEmptyFolder), true);

    const handledOutside = yield* removeEmptyScratchFolder({
      baseDir,
      targetPath: outsideFolder,
    });
    assert.equal(handledOutside, false);
    assert.equal(yield* fileSystem.exists(outsideFolder), true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
