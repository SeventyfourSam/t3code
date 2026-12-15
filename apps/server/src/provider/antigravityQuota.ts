/**
 * Fetches and normalizes Antigravity 5h/weekly quota windows from `daily-cloudcode-pa` (or macOS keyring CLI fallback).
 * Called by `provider/custom/antigravityQuotaDriver.ts` (`readAntigravityQuota`, `antigravityAccountEmail`).
 * Reads `<profileDir>/antigravity-acp/antigravity-oauth-token` and triggers caller-supplied renewal once on expiry or HTTP 401.
 */
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const decodeCredential = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id_token_email: Schema.optional(Schema.String),
      token: Schema.Struct({ access_token: Schema.NonEmptyString, expiry: Schema.String }),
    }),
  ),
);

export const antigravityAccountEmail = Effect.fn("Antigravity.accountEmail")(function* (
  path: string,
) {
  return yield* (yield* FileSystem.FileSystem).readFileString(path).pipe(
    Effect.flatMap(decodeCredential),
    Effect.map((c) => c.id_token_email?.trim() || undefined),
    Effect.orElseSucceed(() => undefined),
  );
});

const Bucket = Schema.Struct({
  bucketId: Schema.String,
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
});
const Group = Schema.Struct({ displayName: Schema.String, buckets: Schema.Array(Bucket) });
const Summary = Schema.Struct({ groups: Schema.Array(Group) });
const CliBucket = Bucket.pipe(
  Schema.encodeKeys({
    bucketId: "id",
    remainingFraction: "remaining_fraction",
    resetTime: "reset_time",
  }),
);
const CliGroup = Schema.Struct({ ...Group.fields, buckets: Schema.Array(CliBucket) }).pipe(
  Schema.encodeKeys({ displayName: "name" }),
);
const decodeCliUsage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("SUCCESS"),
      num_turns: Schema.Literal(0),
      command: Schema.Struct({
        name: Schema.Literal("usage"),
        data: Schema.Struct({ groups: Schema.Array(CliGroup) }),
      }),
    }),
  ),
);

// Keeps only recognized `(gemini|3p)-(5h|weekly)` buckets with valid `[0, 1]` remaining fractions.
export function antigravityQuotaWindows(summary: typeof Summary.Type) {
  const windows: ServerProviderUsageWindow[] = [];
  for (const g of summary.groups) {
    for (const { bucketId: id, remainingFraction: rem, resetTime } of g.buckets) {
      if (
        !/^(gemini|3p)-(5h|weekly)$/.test(id) ||
        rem === undefined ||
        !Number.isFinite(rem) ||
        rem < 0 ||
        rem > 1
      )
        continue;
      const weekly = id.endsWith("-weekly");
      windows.push({
        id,
        label: g.displayName + (weekly ? " · 7d" : " · 5h"),
        kind: weekly ? "weekly" : "session",
        windowDurationMins: weekly ? 10080 : 300,
        usedPercent: 100 * (1 - rem),
        ...(resetTime && Date.parse(resetTime) > 0 ? { resetsAt: resetTime } : {}),
      });
    }
  }
  return windows;
}

export const readAntigravityQuota = Effect.fn("Antigravity.readQuota")(function* (
  credPath: string,
  renew: Effect.Effect<void>,
  readVersion: Effect.Effect<string | null>,
  readKeyringQuota?: Effect.Effect<string | undefined>,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const readToken = fs.readFileString(credPath).pipe(
    Effect.flatMap(decodeCredential),
    Effect.map((v) => v.token),
  );
  const query = (token: string, version: string) =>
    http
      .execute(
        // Antigravity ACP/CLI serves turns and /usage on daily-cloudcode-pa; prod cloudcode-pa stays at 100%.
        HttpClientRequest.post(
          "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        ).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeader("user-agent", `antigravity/cli/${version}`),
          HttpClientRequest.bodyJsonUnsafe({}),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("10 seconds"),
      );

  return yield* Effect.gen(function* () {
    if (readKeyringQuota && !(yield* fs.exists(credPath))) {
      // Before 1.1.11 print mode did not implement the read-only /usage command.
      const v = yield* readVersion;
      if (!v || !parseSemver(v) || compareSemverVersions(v, "1.1.11") < 0) return [];
      const out = yield* readKeyringQuota;
      return out ? antigravityQuotaWindows((yield* decodeCliUsage(out)).command.data) : [];
    }
    const token = yield* readToken;
    // Google omits Gemini allowances when the CLI version in the user agent is unrecognized.
    const v = yield* readVersion;
    if (!v) return [];
    // Skip the first request when the stored token is already expired; renew once on expiry or HTTP 401 before failing closed.
    let res =
      Date.parse(token.expiry) > Date.parse(checkedAt)
        ? yield* query(token.access_token, v)
        : undefined;
    if (!res || res.status === 401) {
      yield* renew;
      res = yield* query((yield* readToken).access_token, v);
    }
    return antigravityQuotaWindows(
      yield* HttpClientResponse.schemaBodyJson(Summary)(
        yield* HttpClientResponse.filterStatusOk(res),
      ),
    );
  }).pipe(
    Effect.map((windows) =>
      windows.length
        ? makeUsageLimits({ checkedAt, windows })
        : makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
    ),
    Effect.orElseSucceed(() => makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })),
  );
});
