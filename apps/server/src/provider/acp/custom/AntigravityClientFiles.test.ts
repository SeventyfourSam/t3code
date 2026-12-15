import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityClientTextFile } from "../AntigravityClientFiles.ts";

describe("readAntigravityClientTextFile", () => {
  it.effect(
    "keeps small files intact and truncates unranged or bulk-default reads of large files",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-client-files-" });

        const smallPath = path.join(dir, "small.ts");
        const smallText = Array.from(
          { length: 40 },
          (_, i) => `const line${i + 1} = ${i + 1};`,
        ).join("\n");
        yield* fileSystem.writeFileString(smallPath, smallText);

        const largePath = path.join(dir, "large.ts");
        const largeLines = Array.from(
          { length: 400 },
          (_, i) => `export const v${i + 1} = ${i + 1};`,
        );
        yield* fileSystem.writeFileString(largePath, largeLines.join("\n"));

        const smallResult = yield* readAntigravityClientTextFile({
          fileSystem,
          path,
          allowedRoots: [dir],
          request: { sessionId: "s1", path: smallPath },
        });
        expect(smallResult.content).toBe(smallText);

        const unrangedLarge = yield* readAntigravityClientTextFile({
          fileSystem,
          path,
          allowedRoots: [dir],
          request: { sessionId: "s1", path: largePath },
        });
        expect(unrangedLarge.content).toContain("export const v200 = 200;");
        expect(unrangedLarge.content).not.toContain("export const v201 = 201;");
        expect(unrangedLarge.content).toContain("[Truncated at line 200 of 400.");
        expect(unrangedLarge.content).toContain("rg -n");

        const bulkDefaultLarge = yield* readAntigravityClientTextFile({
          fileSystem,
          path,
          allowedRoots: [dir],
          request: { sessionId: "s1", path: largePath, line: 1, limit: 800 },
        });
        expect(bulkDefaultLarge.content).toContain("[Truncated at line 200 of 400.");

        const targetedSlice = yield* readAntigravityClientTextFile({
          fileSystem,
          path,
          allowedRoots: [dir],
          request: { sessionId: "s1", path: largePath, line: 251, limit: 50 },
        });
        expect(targetedSlice.content).toContain("export const v251 = 251;");
        expect(targetedSlice.content).toContain("export const v300 = 300;");
        expect(targetedSlice.content).not.toContain("[Truncated");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
