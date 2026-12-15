import * as NodeOS from "node:os";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/u;
const MAX_WALK_ENTRIES = 10_000;
const codexPathCache = new Map<string, string>();

export interface NativeCoreStorageMeasurement {
  readonly bytes: number | null;
  readonly fileCount: number;
}

interface NativeCoreLocationInput {
  readonly driver: string;
  readonly nativeId: string | null;
  readonly stateDir: string | undefined;
  readonly claudeHome?: string | undefined;
  readonly codexHome?: string | undefined;
}

const readDirSafe = (fs: FileSystem.FileSystem, dir: string) =>
  fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));

const statSafe = (fs: FileSystem.FileSystem, full: string) =>
  fs.stat(full).pipe(Effect.orElseSucceed(() => null));

const resolveHomeRoot = (
  path: Path.Path,
  explicit: string | undefined,
  envKey: string,
  dotDir: string,
) =>
  explicit
    ? Effect.succeed(explicit)
    : Config.String(envKey).pipe(
        Config.withDefault(""),
        Effect.orElseSucceed(() => ""),
        Effect.map((envVal) => envVal || path.join(NodeOS.homedir(), dotDir)),
      );

const walkDirSize = Effect.fn("NativeCoreStorage.walkDirSize")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rootDir: string,
) {
  let bytes = 0;
  let fileCount = 0;
  let visited = 0;
  const queue = [rootDir];
  while (queue.length > 0 && visited < MAX_WALK_ENTRIES) {
    const current = queue.pop()!;
    for (const name of yield* readDirSafe(fs, current)) {
      if (visited >= MAX_WALK_ENTRIES) break;
      visited += 1;
      const full = path.join(current, name);
      const info = yield* statSafe(fs, full);
      if (!info) continue;
      if (info.type === "Directory") queue.push(full);
      else if (info.type === "File") {
        bytes += Number(info.size);
        fileCount += 1;
      }
    }
  }
  return { bytes, fileCount };
});

const findCodexRolloutPath = Effect.fn("NativeCoreStorage.findCodexRolloutPath")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  codexSessionsRoot: string,
  nativeId: string,
) {
  const cached = codexPathCache.get(nativeId);
  if (cached) {
    if (yield* fs.exists(cached).pipe(Effect.orElseSucceed(() => false))) return cached;
    codexPathCache.delete(nativeId);
  }
  const suffix = `${nativeId}.jsonl`;
  for (const year of [...(yield* readDirSafe(fs, codexSessionsRoot))].sort().reverse()) {
    const yearDir = path.join(codexSessionsRoot, year);
    for (const month of [...(yield* readDirSafe(fs, yearDir))].sort().reverse()) {
      const monthDir = path.join(yearDir, month);
      for (const day of [...(yield* readDirSafe(fs, monthDir))].sort().reverse()) {
        const dayDir = path.join(monthDir, day);
        const match = (yield* readDirSafe(fs, dayDir)).find((name) => name.endsWith(suffix));
        if (match) {
          const found = path.join(dayDir, match);
          if (codexPathCache.size > 512) codexPathCache.clear();
          codexPathCache.set(nativeId, found);
          return found;
        }
      }
    }
  }
  return null;
});

export const measureNativeCoreStorage = Effect.fn("NativeCoreStorage.measure")(function* (
  input: NativeCoreLocationInput,
) {
  if (!input.nativeId || !SAFE_ID_RE.test(input.nativeId)) {
    return { bytes: null, fileCount: 0 } satisfies NativeCoreStorageMeasurement;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (input.driver === "claudeAgent") {
    const projectsDir = path.join(
      yield* resolveHomeRoot(path, input.claudeHome, "CLAUDE_CONFIG_DIR", ".claude"),
      "projects",
    );
    let totalBytes = 0;
    let fileCount = 0;
    for (const dir of yield* readDirSafe(fs, projectsDir)) {
      const info = yield* statSafe(fs, path.join(projectsDir, dir, `${input.nativeId}.jsonl`));
      if (info?.type === "File") {
        totalBytes += Number(info.size);
        fileCount += 1;
      }
      const companionDir = path.join(projectsDir, dir, input.nativeId);
      if ((yield* statSafe(fs, companionDir))?.type === "Directory") {
        const sub = yield* walkDirSize(fs, path, companionDir);
        totalBytes += sub.bytes;
        fileCount += sub.fileCount;
      }
    }
    return { bytes: totalBytes, fileCount };
  }

  if (input.driver === "codex") {
    const codexRoot = yield* resolveHomeRoot(path, input.codexHome, "CODEX_HOME", ".codex");
    const rolloutPath = yield* findCodexRolloutPath(
      fs,
      path,
      path.join(codexRoot, "sessions"),
      input.nativeId,
    );
    const info = rolloutPath ? yield* statSafe(fs, rolloutPath) : null;
    return info?.type === "File"
      ? { bytes: Number(info.size), fileCount: 1 }
      : { bytes: 0, fileCount: 0 };
  }

  if (input.driver === "antigravity" && input.stateDir) {
    const agyRoot = path.join(input.stateDir, "providers", "antigravity");
    let totalBytes = 0;
    let fileCount = 0;
    for (const profile of yield* readDirSafe(fs, agyRoot)) {
      const brainDir = path.join(agyRoot, profile, "antigravity-acp", "brain", input.nativeId);
      if ((yield* statSafe(fs, brainDir))?.type === "Directory") {
        const sub = yield* walkDirSize(fs, path, brainDir);
        totalBytes += sub.bytes;
        fileCount += sub.fileCount;
      }
    }
    return { bytes: totalBytes, fileCount };
  }

  return { bytes: null, fileCount: 0 };
});

export const resolveNativeCoreTranscriptPath = Effect.fn("NativeCoreStorage.resolveTranscriptPath")(
  function* (input: NativeCoreLocationInput) {
    if (!input.nativeId || !SAFE_ID_RE.test(input.nativeId)) return null as string | null;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    if (input.driver === "claudeAgent") {
      const projectsDir = path.join(
        yield* resolveHomeRoot(path, input.claudeHome, "CLAUDE_CONFIG_DIR", ".claude"),
        "projects",
      );
      for (const dir of yield* readDirSafe(fs, projectsDir)) {
        const jsonlPath = path.join(projectsDir, dir, `${input.nativeId}.jsonl`);
        if ((yield* statSafe(fs, jsonlPath))?.type === "File") return jsonlPath;
      }
      return null;
    }

    if (input.driver === "codex") {
      const codexRoot = yield* resolveHomeRoot(path, input.codexHome, "CODEX_HOME", ".codex");
      return yield* findCodexRolloutPath(
        fs,
        path,
        path.join(codexRoot, "sessions"),
        input.nativeId,
      );
    }

    if (input.driver === "antigravity" && input.stateDir) {
      const agyRoot = path.join(input.stateDir, "providers", "antigravity");
      for (const profile of yield* readDirSafe(fs, agyRoot)) {
        const logsDir = path.join(
          agyRoot,
          profile,
          "antigravity-acp",
          "brain",
          input.nativeId,
          ".system_generated",
          "logs",
        );
        for (const candidate of ["transcript_full.jsonl", "transcript.jsonl"]) {
          const full = path.join(logsDir, candidate);
          if ((yield* statSafe(fs, full))?.type === "File") return full;
        }
      }
    }

    return null;
  },
);
