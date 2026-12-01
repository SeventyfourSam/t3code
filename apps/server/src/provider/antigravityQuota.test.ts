import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import { antigravityQuotaWindows, readAntigravityQuota } from "./antigravityQuota.ts";
import { matchesAntigravityQuota } from "@t3tools/shared/usageLimits";

it("preserves separate Google and third-party allowances, including zero and unknown balances", () => {
  const windows = antigravityQuotaWindows({
    groups: [
      {
        displayName: "Gemini",
        buckets: [
          { bucketId: "gemini-5h", remainingFraction: 0, resetTime: "2030-01-01T12:00:00Z" },
          { bucketId: "gemini-weekly", remainingFraction: 0.75 },
        ],
      },
      {
        displayName: "Third-party",
        buckets: [
          { bucketId: "3p-5h", remainingFraction: 1 },
          { bucketId: "3p-weekly" },
          { bucketId: "other", remainingFraction: 0.5 },
        ],
      },
    ],
  });
  expect(windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
    ["gemini-5h", 100],
    ["gemini-weekly", 25],
    ["3p-5h", 0],
  ]);
  expect(windows[0]?.resetsAt).toBe("2030-01-01T12:00:00Z");
  expect(
    windows.filter(({ id }) => matchesAntigravityQuota(id, "claude-opus-4-6")).map(({ id }) => id),
  ).toEqual(["3p-5h"]);
  expect(
    windows.filter(({ id }) => matchesAntigravityQuota(id, "gemini-3-pro")).map(({ id }) => id),
  ).toEqual(["gemini-5h", "gemini-weekly"]);
});

it.effect(
  "sends the CLI version required for Gemini and never publishes a versionless partial response",
  () =>
    Effect.gen(function* () {
      const agents: string[] = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const agent = request.headers["user-agent"] ?? "";
          agents.push(agent);
          const groups = ["3p", ...(agent === "antigravity/cli/1.5.20" ? ["gemini"] : [])].map(
            (id) => ({
              displayName: id,
              buckets: ["5h", "weekly"].map((window) => ({
                bucketId: id + "-" + window,
                remainingFraction: 1,
              })),
            }),
          );
          return HttpClientResponse.fromWeb(request, Response.json({ groups }));
        }),
      );
      const credential = FileSystem.makeNoop({
        readFileString: () =>
          Effect.succeed(
            JSON.stringify({ token: { access_token: "fixture", expiry: "2099-01-01T00:00:00Z" } }),
          ),
      });
      const read = (version: string | null) =>
        readAntigravityQuota(
          "fixture",
          Effect.die("unnecessary renewal"),
          Effect.succeed(version),
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(FileSystem.FileSystem, credential),
        );
      expect((yield* read(null)).unavailable?.reason).toBe("probeFailed");
      expect((yield* read("1.5.20")).windows.map(({ id }) => id)).toEqual([
        "3p-5h",
        "gemini-5h",
        "3p-weekly",
        "gemini-weekly",
      ]);
      expect(agents).toEqual(["antigravity/cli/1.5.20"]);
    }),
);
