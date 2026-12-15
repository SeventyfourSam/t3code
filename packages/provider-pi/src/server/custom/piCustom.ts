/**
 * Custom Pi provider helpers for verified native JSONL transcript deletion, read-only history checks,
 * and branch-to-message alignment. Hooked into `packages/provider-pi/src/server/driver.ts` and
 * `packages/provider-pi/src/server/adapter.ts`.
 */
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { PiSettings } from "../../settings.ts";
import type { piUsageReader } from "../usage.ts";

const decodeHeader = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("session"),
      id: Schema.String.check(Schema.isUUID()),
      cwd: Schema.String,
    }),
  ),
);

// Defense-in-depth before unlinking: requires an absolute `.jsonl` path inside configured transcript
// roots, rejects symlinks (`realPath !== target`), and verifies the header UUID and `cwd` match.
export function piDeleteHistory(
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  usageReader: typeof piUsageReader,
  config: PiSettings,
  environment: Record<string, string | undefined>,
  fs: FileSystem.FileSystem,
  path: Path.Path,
) {
  const err = (detail: string, cause?: unknown) =>
    new ProviderDriverError({
      driver,
      instanceId,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const refuse = () => err("Unverified Pi session transcript.");
  return Effect.fn("PiDriver.deleteNativeHistory")(
    function* ({ cwd, nativeId }: { readonly cwd: string; readonly nativeId: string }) {
      if (
        usageReader.kind !== "transcripts" ||
        !path.isAbsolute(nativeId) ||
        !nativeId.endsWith(".jsonl")
      ) {
        return yield* refuse();
      }
      const roots = yield* usageReader
        .directories({ config, environment, instanceId, configured: true }, { awaitRefresh: false })
        .pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      const target = path.resolve(nativeId);
      const inside = roots.some(({ dir }) => {
        const rel = path.relative(dir, target);
        return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
      });
      if (!inside) return yield* refuse();
      if (!(yield* fs.exists(target))) return;
      if ((yield* fs.realPath(target)) !== target) return yield* refuse();
      const header = yield* fs
        .stream(target)
        .pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
      if (Option.isNone(header)) return yield* refuse();
      const decoded = yield* decodeHeader(header.value);
      if (path.relative(path.resolve(decoded.cwd), path.resolve(cwd)) !== "")
        return yield* refuse();
      yield* fs.remove(target);
    },
    Effect.mapError((cause) => err("Could not delete Pi session history.", cause)),
  );
}

export const verifyPiReadHistoryOnly = Effect.fn("PiAdapter.verifyReadHistoryOnly")(function* <E>(
  path: string | undefined,
  fs: FileSystem.FileSystem,
  protocolError: (detail: string, cause?: unknown) => E,
) {
  const ok = path
    ? yield* fs
        .exists(path)
        .pipe(Effect.mapError((c) => protocolError("Could not inspect the Pi transcript.", c)))
    : false;
  if (!ok)
    return yield* Effect.fail(
      protocolError("The requested Pi transcript is unavailable in this workspace."),
    );
});

// Requires complete ancestry (`reachedStop`), exact user-turn count parity, and <1s timestamp skew
// against reversed ancestry IDs so branch cursors never bind to the wrong turn after edits.
export function matchPiBranchUserEntries(
  branch: { readonly entries: ReadonlyMap<string, { readonly timestamp?: number | null }> } | null,
  ancestry: { readonly reachedStop: boolean; readonly userEntryIds: ReadonlyArray<string> } | null,
  activeMessages: unknown,
): ReadonlyArray<string> | undefined {
  if (!branch || !ancestry?.reachedStop || !Array.isArray(activeMessages)) return undefined;
  const ids = [...ancestry.userEntryIds].reverse();
  const users = activeMessages.filter(
    (m): m is { readonly timestamp?: unknown } =>
      typeof m === "object" && m !== null && (m as { role?: unknown }).role === "user",
  );
  return ids.length === users.length &&
    users.every(
      (m, i) =>
        typeof m.timestamp === "number" &&
        Number.isFinite(m.timestamp) &&
        Math.abs((branch.entries.get(ids[i]!)?.timestamp ?? -Infinity) - m.timestamp) < 1000,
    )
    ? ids
    : undefined;
}
