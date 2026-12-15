/**
 * Project lifecycle helpers for symlink-safe scratch-folder cleanup and awaiting child thread native history deletion.
 * Hooked from `custom/wsCustom.ts` (`removeEmptyScratchFolder`) and `project/ProjectService.ts` (`awaitChildThreadNativeDeletion`).
 * Enforces real-path containment under the managed scratch root and blocks until outbox `provider-history.finalize` commits `deletedAt`.
 */
import type { ThreadId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { removeEmptyDirectory } from "../../vcs/removeEmptyDirectory.ts";
import { scratchFolderRoot } from "../ManagedProjectFolders.ts";

// Verifies both lexical and `realPath` parent containment under `scratchRoot` and rejects symlinks via `lstat` before removing.
export const removeEmptyScratchFolder = Effect.fn("ManagedProjectFolders.removeEmptyScratchFolder")(
  function* ({ baseDir, targetPath }: { readonly baseDir: string; readonly targetPath: string }) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const same = (a: string, b: string) =>
      normalizeProjectPathForComparison(a) === normalizeProjectPathForComparison(b);
    const scratchRoot = scratchFolderRoot(baseDir, path);
    const resolved = path.resolve(targetPath);
    if (!same(path.dirname(resolved), scratchRoot)) return false;
    const realRoot = yield* fs.realPath(scratchRoot).pipe(Effect.orElseSucceed(() => null));
    if (realRoot === null) return false;
    const stat = yield* fs.lstat(resolved).pipe(Effect.orElseSucceed(() => null));
    if (stat === null) return true;
    if (stat.type === "SymbolicLink" || stat.type !== "Directory") return false;
    const realTarget = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => null));
    if (realTarget === null || !same(path.dirname(realTarget), realRoot)) return false;
    yield* removeEmptyDirectory(realTarget).pipe(Effect.ignore);
    return true;
  },
);

// Awaits the outbox `provider-history.finalize` effect and re-reads `deletedAt` to confirm native deletion succeeded.
export const awaitChildThreadNativeDeletion = Effect.fn(
  "ProjectService.awaitChildThreadNativeDeletion",
)(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  outbox: Option.Option<EffectOutbox.EffectOutboxV2["Service"]>,
  threadId: ThreadId,
) {
  const current = yield* projections.getThread(threadId);
  if (current.deletedAt) return;
  if (!current.nativeDeletionPending)
    return yield* Effect.fail("Native session deletion did not complete.");
  if (Option.isNone(outbox)) return yield* Effect.fail("Native deletion worker is unavailable.");
  yield* outbox.value.awaitSettled(
    `effect:${current.nativeDeletionPending}:provider-history.finalize`,
  );
  if (!(yield* projections.getThread(threadId)).deletedAt) {
    return yield* Effect.fail("Could not delete the project's native session history.");
  }
});
