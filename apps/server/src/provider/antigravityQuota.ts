import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const Credential = Schema.fromJsonString(
  Schema.Struct({
    id_token_email: Schema.optional(Schema.String),
    token: Schema.Struct({ access_token: Schema.NonEmptyString, expiry: Schema.String }),
  }),
);
export const antigravityAccountEmail = Effect.fn("Antigravity.accountEmail")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(path).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Credential)),
    Effect.map((credential) => credential.id_token_email?.trim() || undefined),
    Effect.orElseSucceed(() => undefined),
  );
});

const Summary = Schema.Struct({
  groups: Schema.Array(
    Schema.Struct({
      displayName: Schema.String,
      buckets: Schema.Array(
        Schema.Struct({
          bucketId: Schema.String,
          remainingFraction: Schema.optional(Schema.Number),
          resetTime: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

export function antigravityQuotaWindows(summary: typeof Summary.Type) {
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of summary.groups) {
    for (const { bucketId, remainingFraction, resetTime } of group.buckets) {
      if (
        !/^(gemini|3p)-(5h|weekly)$/.test(bucketId) ||
        remainingFraction === undefined ||
        !Number.isFinite(remainingFraction) ||
        remainingFraction < 0 ||
        remainingFraction > 1
      )
        continue;
      const weekly = bucketId.endsWith("-weekly");
      windows.push({
        id: bucketId,
        label: group.displayName + (weekly ? " · 7d" : " · 5h"),
        kind: weekly ? "weekly" : "session",
        windowDurationMins: weekly ? 10080 : 300,
        usedPercent: 100 * (1 - remainingFraction),
        ...(resetTime && Number.isFinite(Date.parse(resetTime)) ? { resetsAt: resetTime } : {}),
      });
    }
  }
  return windows;
}

export const readAntigravityQuota = Effect.fn("Antigravity.readQuota")(function* (
  credentialPath: string,
  renew: Effect.Effect<void>,
  readVersion: Effect.Effect<string | null>,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const credential = fs.readFileString(credentialPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Credential)),
    Effect.map((value) => value.token),
  );
  const query = (token: string, version: string) =>
    http
      .execute(
        HttpClientRequest.post(
          "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        ).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeader("user-agent", "antigravity/cli/" + version),
          HttpClientRequest.bodyJsonUnsafe({}),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("10 seconds"),
      );
  return yield* Effect.gen(function* () {
    const token = yield* credential;
    // Google omits Gemini allowances when the CLI version in the user agent is unrecognized.
    const version = yield* readVersion;
    if (!version) return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    const fresh = Date.parse(token.expiry) > Date.parse(checkedAt);
    let response = fresh ? yield* query(token.access_token, version) : undefined;
    if (!response || response.status === 401) {
      yield* renew;
      response = yield* query((yield* credential).access_token, version);
    }
    const summary = yield* HttpClientResponse.schemaBodyJson(Summary)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    const windows = antigravityQuotaWindows(summary);
    return windows.length
      ? makeUsageLimits({ checkedAt, windows })
      : makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }).pipe(
    Effect.orElseSucceed(() => makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })),
  );
});
