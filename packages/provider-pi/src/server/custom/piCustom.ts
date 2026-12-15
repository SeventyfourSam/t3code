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

const decodePiSessionHeader = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("session"),
      id: Schema.String.check(Schema.isUUID()),
      cwd: Schema.String,
    }),
  ),
);

export function makePiDeleteNativeHistory(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly usageReader: typeof piUsageReader;
  readonly config: PiSettings;
  readonly processEnv: Record<string, string | undefined>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
}) {
  const { driver, instanceId, usageReader, config, processEnv, fileSystem, pathService } = input;
  return Effect.fn("PiDriver.deleteNativeHistory")(
    function* ({ cwd, nativeId }: { readonly cwd: string; readonly nativeId: string }) {
      const refuse = () =>
        new ProviderDriverError({
          driver,
          instanceId,
          detail: "Unverified Pi session transcript.",
        });
      if (
        usageReader.kind !== "transcripts" ||
        !pathService.isAbsolute(nativeId) ||
        !nativeId.endsWith(".jsonl")
      ) {
        return yield* refuse();
      }
      const roots = yield* usageReader
        .directories(
          { config, environment: processEnv, instanceId, configured: true },
          { awaitRefresh: false },
        )
        .pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        );
      const target = pathService.resolve(nativeId);
      const contained = roots.some(({ dir }) => {
        const relative = pathService.relative(dir, target);
        return relative && !relative.startsWith("..") && !pathService.isAbsolute(relative);
      });
      if (!contained) return yield* refuse();
      if (!(yield* fileSystem.exists(target))) return;
      if ((yield* fileSystem.realPath(target)) !== target) return yield* refuse();
      const header = yield* fileSystem
        .stream(target)
        .pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
      if (Option.isNone(header)) return yield* refuse();
      const decoded = yield* decodePiSessionHeader(header.value);
      if (pathService.relative(pathService.resolve(decoded.cwd), pathService.resolve(cwd)) !== "") {
        return yield* refuse();
      }
      yield* fileSystem.remove(target);
    },
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver,
          instanceId,
          detail: "Could not delete Pi session history.",
          cause,
        }),
    ),
  );
}

export const verifyPiReadHistoryOnly = Effect.fn("PiAdapter.verifyReadHistoryOnly")(function* <E>(
  initialSessionPath: string | undefined,
  fileSystem: FileSystem.FileSystem,
  protocolError: (detail: string, cause?: unknown) => E,
) {
  if (
    !initialSessionPath ||
    !(yield* fileSystem
      .exists(initialSessionPath)
      .pipe(
        Effect.mapError((cause) => protocolError("Could not inspect the Pi transcript.", cause)),
      ))
  ) {
    return yield* Effect.fail(
      protocolError("The requested Pi transcript is unavailable in this workspace."),
    );
  }
});

export function matchPiBranchUserEntries(
  branch: {
    readonly entries: ReadonlyMap<string, { readonly timestamp?: number | null }>;
    readonly leafId: string | null;
  } | null,
  ancestry: { readonly reachedStop: boolean; readonly userEntryIds: ReadonlyArray<string> } | null,
  activeMessages: unknown,
  recordString: (value: unknown, key: string) => string | undefined,
  recordNumber: (value: unknown, key: string) => number | undefined,
): ReadonlyArray<string> | undefined {
  if (!branch || !ancestry?.reachedStop) return undefined;
  const userEntries = [...ancestry.userEntryIds].reverse();
  const users = Array.isArray(activeMessages)
    ? activeMessages.filter((m) => recordString(m, "role") === "user")
    : [];
  if (userEntries.length !== users.length) return undefined;
  const matched = users.every((m, i) => {
    const at = recordNumber(m, "timestamp");
    return (
      at !== undefined &&
      Math.abs((branch.entries.get(userEntries[i]!)?.timestamp ?? -Infinity) - at) < 1000
    );
  });
  return matched ? userEntries : undefined;
}
