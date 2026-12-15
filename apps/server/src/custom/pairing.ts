/**
 * Non-expiring pairing session policy turning `one-time-token` pairings into persistent until-revoked auth sessions.
 * Hooked from `auth/SessionStore.ts` (`sessionDeadline`, `isPersistentPairingClaims`) and `persistence/Migrations.ts` (`preserveExistingPairings`).
 * Stores sentinel ISO timestamp `9999-12-31T23:59:59.999Z` in `auth_sessions` so existing clients still parse session expiry fields.
 */
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const plainPairingSubject = "one-time-token";
// Released clients require an ISO timestamp for a listed session.
export const pairedUntilRevoked = DateTime.makeUnsafe("9999-12-31T23:59:59.999Z");

export const sessionDeadline = (from: DateTime.Utc, duration: Duration.Duration) =>
  Duration.isFinite(duration)
    ? DateTime.add(from, { milliseconds: Duration.toMillis(duration) })
    : pairedUntilRevoked;

export const isPersistentPairingClaims = (claims: {
  readonly sub: string;
  readonly method: string;
}) =>
  claims.sub === plainPairingSubject &&
  (claims.method === "browser-session-cookie" || claims.method === "bearer-access-token");

// Migration backfill: extend active non-revoked pairing sessions without resurrecting already-expired or revoked rows.
export const preserveExistingPairings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const deadline = DateTime.formatIso(pairedUntilRevoked);
  yield* sql`UPDATE auth_sessions SET expires_at = ${deadline}
    WHERE subject = ${plainPairingSubject} AND revoked_at IS NULL
      AND method IN ('browser-session-cookie', 'bearer-access-token', 'dpop-access-token')
      AND expires_at > ${now} AND expires_at < ${deadline}`;
});
