import * as NodeOS from "node:os";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/u;
const MAX_WALK_ENTRIES = 10_000;

export interface NativeCoreStorageMeasurement {
  readonly bytes: number | null;
  readonly fileCount: number;
}

const codexPathCache = new Map<string, string>();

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
    const entries = yield* fs
      .readDirectory(current)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    for (const name of entries) {
      if (visited >= MAX_WALK_ENTRIES) break;
      visited += 1;
      const full = path.join(current, name);
      const info = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => null));
      if (!info) continue;
      if (info.type === "Directory") {
        queue.push(full);
      } else if (info.type === "File") {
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
    const exists = yield* fs.exists(cached).pipe(Effect.orElseSucceed(() => false));
    if (exists) return cached;
    codexPathCache.delete(nativeId);
  }
  const suffix = `${nativeId}.jsonl`;
  const years = yield* fs
    .readDirectory(codexSessionsRoot)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  // Search newest YYYY/MM/DD directories first.
  for (const year of [...years].sort().reverse()) {
    const yearDir = path.join(codexSessionsRoot, year);
    const months = yield* fs
      .readDirectory(yearDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    for (const month of [...months].sort().reverse()) {
      const monthDir = path.join(yearDir, month);
      const days = yield* fs
        .readDirectory(monthDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const day of [...days].sort().reverse()) {
        const dayDir = path.join(monthDir, day);
        const files = yield* fs
          .readDirectory(dayDir)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        const match = files.find((name) => name.endsWith(suffix));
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

/** Measures on-disk native storage bytes for one provider core without modifying any files. */
export const measureNativeCoreStorage = Effect.fn("NativeCoreStorage.measure")(function* (input: {
  readonly driver: string;
  readonly nativeId: string | null;
  readonly stateDir: string | undefined;
  readonly claudeHome?: string | undefined;
  readonly codexHome?: string | undefined;
}) {
  if (!input.nativeId || !SAFE_ID_RE.test(input.nativeId)) {
    return { bytes: null, fileCount: 0 } satisfies NativeCoreStorageMeasurement;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = NodeOS.homedir();

  if (input.driver === "claudeAgent") {
    const envClaudeDir = yield* Config.String("CLAUDE_CONFIG_DIR").pipe(
      Config.withDefault(""),
      Effect.orElseSucceed(() => ""),
    );
    const projectsDir = path.join(
      input.claudeHome ?? (envClaudeDir || path.join(home, ".claude")),
      "projects",
    );
    const projectDirs = yield* fs
      .readDirectory(projectsDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    let totalBytes = 0;
    let fileCount = 0;
    for (const dir of projectDirs) {
      const jsonlPath = path.join(projectsDir, dir, `${input.nativeId}.jsonl`);
      const info = yield* fs.stat(jsonlPath).pipe(Effect.orElseSucceed(() => null));
      if (info && info.type === "File") {
        totalBytes += Number(info.size);
        fileCount += 1;
      }
      const companionDir = path.join(projectsDir, dir, input.nativeId);
      const compInfo = yield* fs.stat(companionDir).pipe(Effect.orElseSucceed(() => null));
      if (compInfo && compInfo.type === "Directory") {
        const sub = yield* walkDirSize(fs, path, companionDir);
        totalBytes += sub.bytes;
        fileCount += sub.fileCount;
      }
    }
    return fileCount > 0 ? { bytes: totalBytes, fileCount } : { bytes: 0, fileCount: 0 };
  }

  if (input.driver === "codex") {
    const envCodexHome = yield* Config.String("CODEX_HOME").pipe(
      Config.withDefault(""),
      Effect.orElseSucceed(() => ""),
    );
    const codexRoot = input.codexHome ?? (envCodexHome || path.join(home, ".codex"));
    const rolloutPath = yield* findCodexRolloutPath(
      fs,
      path,
      path.join(codexRoot, "sessions"),
      input.nativeId,
    );
    if (!rolloutPath) return { bytes: 0, fileCount: 0 };
    const info = yield* fs.stat(rolloutPath).pipe(Effect.orElseSucceed(() => null));
    if (!info || info.type !== "File") return { bytes: 0, fileCount: 0 };
    return { bytes: Number(info.size), fileCount: 1 };
  }

  if (input.driver === "antigravity" && input.stateDir) {
    const agyRoot = path.join(input.stateDir, "providers", "antigravity");
    const profiles = yield* fs
      .readDirectory(agyRoot)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    let totalBytes = 0;
    let fileCount = 0;
    for (const profile of profiles) {
      const brainDir = path.join(agyRoot, profile, "antigravity-acp", "brain", input.nativeId);
      const info = yield* fs.stat(brainDir).pipe(Effect.orElseSucceed(() => null));
      if (info && info.type === "Directory") {
        const sub = yield* walkDirSize(fs, path, brainDir);
        totalBytes += sub.bytes;
        fileCount += sub.fileCount;
      }
    }
    return { bytes: totalBytes, fileCount };
  }

  return { bytes: null, fileCount: 0 };
});

/** Resolves the primary JSONL transcript file for an active provider core without modifying disk. */
export const resolveNativeCoreTranscriptPath = Effect.fn("NativeCoreStorage.resolveTranscriptPath")(
  function* (input: {
    readonly driver: string;
    readonly nativeId: string | null;
    readonly stateDir: string | undefined;
    readonly claudeHome?: string | undefined;
    readonly codexHome?: string | undefined;
  }) {
    if (!input.nativeId || !SAFE_ID_RE.test(input.nativeId)) {
      return null as string | null;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = NodeOS.homedir();

    if (input.driver === "claudeAgent") {
      const envClaudeDir = yield* Config.String("CLAUDE_CONFIG_DIR").pipe(
        Config.withDefault(""),
        Effect.orElseSucceed(() => ""),
      );
      const projectsDir = path.join(
        input.claudeHome ?? (envClaudeDir || path.join(home, ".claude")),
        "projects",
      );
      const projectDirs = yield* fs
        .readDirectory(projectsDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const dir of projectDirs) {
        const jsonlPath = path.join(projectsDir, dir, `${input.nativeId}.jsonl`);
        const info = yield* fs.stat(jsonlPath).pipe(Effect.orElseSucceed(() => null));
        if (info && info.type === "File") {
          return jsonlPath;
        }
      }
      return null;
    }

    if (input.driver === "codex") {
      const envCodexHome = yield* Config.String("CODEX_HOME").pipe(
        Config.withDefault(""),
        Effect.orElseSucceed(() => ""),
      );
      const codexRoot = input.codexHome ?? (envCodexHome || path.join(home, ".codex"));
      return yield* findCodexRolloutPath(
        fs,
        path,
        path.join(codexRoot, "sessions"),
        input.nativeId,
      );
    }

    if (input.driver === "antigravity" && input.stateDir) {
      const agyRoot = path.join(input.stateDir, "providers", "antigravity");
      const profiles = yield* fs
        .readDirectory(agyRoot)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const profile of profiles) {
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
          const info = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => null));
          if (info && info.type === "File") {
            return full;
          }
        }
      }
      return null;
    }

    return null;
  },
);
