/**
 * Custom `UsageLimitSources` and `UsageLimitResetFallback` layers supporting `cliproxy` hubs and generic HTTP JSON quota sources.
 * Hooked from `server.ts`, `serverCustom.ts` (`layerStartupRefresh`), `wsCustom.ts`, `ProviderEventIngestor.ts`, and `ProviderRegistry.ts`.
 * Refreshes on demand (no idle polling) with a 1 MiB response cap, last-good probe retention, and secret resolution via `SecretResolver`.
 */
import * as C from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as SecretResolverLayer from "../../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../../secrets/settingsSecretValue.ts";
import { ServerLifecycleEvents } from "../../serverLifecycleEvents.ts";
import * as Settings from "../../serverSettings.ts";
import { makeCliproxyApi } from "../cliproxyApi.ts";
import {
  hubPoolResetAt,
  UsageLimitResetFallback,
  UsageLimitSources,
} from "../UsageLimitSources.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(C.HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) =>
      (bytes += chunk.byteLength) > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk),
    ),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, c) => acc + c,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

const sourceLabel = (id: string, cfg: C.UsageLimitSourceConfig) =>
  cfg.label || URL.parse(cfg.url)?.host || id.trim() || "Usage limit source";

// Retain the last healthy quota reading per `(id, driver, email, workspaceId)` on transient `probeFailed` while refreshing `models`.
function keepLastGoodReadings(
  prev: ReadonlyArray<C.UsageLimitSourceSnapshot>,
  next: ReadonlyArray<C.UsageLimitSourceSnapshot>,
): ReadonlyArray<C.UsageLimitSourceSnapshot> {
  return next.map((src) => {
    const before = prev.find((c) => c.id === src.id && c.endpoint === src.endpoint);
    if (!before) return src;
    return {
      ...src,
      accounts: src.accounts.map((acc) => {
        if (
          acc.usageLimits.unavailable?.reason !== "probeFailed" ||
          (acc.email === undefined && acc.workspaceId === undefined)
        )
          return acc;
        const last = before.accounts.find(
          (c) =>
            c.id === acc.id &&
            c.driver === acc.driver &&
            c.usageLimits.credentialFingerprint === undefined &&
            c.email === acc.email &&
            c.workspaceId === acc.workspaceId,
        );
        return last && !last.usageLimits.unavailable ? { ...last, models: acc.models } : acc;
      }),
    };
  });
}

function samePlainValue<T>(left: T, right: T): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((v, i) => samePlainValue(v, right[i]))
    );
  const [a, b] = [left as Record<string, unknown>, right as Record<string, unknown>];
  for (const k of Object.keys(a))
    if (!samePlainValue(a[k], Object.hasOwn(b, k) ? b[k] : undefined)) return false;
  for (const k of Object.keys(b)) if (!Object.hasOwn(a, k) && b[k] !== undefined) return false;
  return true;
}

const missingKeyMsg = (cfg: C.UsageLimitSourceConfig) =>
  typeof cfg.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";

export const makeCustomUsageLimitSources = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const readKey = (cfg: C.UsageLimitSourceConfig) =>
    resolveSettingsSecrets(secrets, C.UsageLimitSourceConfig, cfg).pipe(
      Effect.map((r) => C.settingsSecretLiteral(r.managementKey)),
    );
  const readConfigs = new Map<string, C.UsageLimitSourceConfig>();
  const stateRef = yield* Ref.make<ReadonlyArray<C.UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<C.UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  const readSource = Effect.fn("UsageLimitSourcesCustom.readSource")(function* (
    id: C.UsageLimitSourceId,
    cfg: C.UsageLimitSourceConfig,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(cfg.url);
    const httpUrl = url && /^https?:$/.test(url.protocol) ? url : undefined;
    const base = {
      id,
      kind: cfg.kind,
      label: sourceLabel(id, cfg),
      ...(cfg.kind === "cliproxy" && httpUrl
        ? {
            origin: httpUrl.origin,
            endpoint: `${httpUrl.origin}${httpUrl.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
          }
        : {}),
      ...(cfg.kind === "http" && httpUrl && !httpUrl.search && cfg.managementKey === ""
        ? { endpoint: `${httpUrl.origin}${httpUrl.pathname}` }
        : {}),
      checkedAt,
    } as const;
    const key = yield* readKey(cfg);
    if (cfg.kind === "http") {
      if (!httpUrl || httpUrl.username || httpUrl.password)
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      if (typeof cfg.managementKey !== "string" && !key)
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      const req = HttpClientRequest.get(httpUrl).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const res = yield* http
        .execute(
          key ? req.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${key}`)) : req,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return res._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: res.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (!key) return { ...base, accounts: [], error: missingKeyMsg(cfg) };
    const accounts = yield* api
      .readAccounts({ url: cfg.url, managementKey: key })
      .pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    const { unreadProviders } = accounts.success;
    return {
      ...base,
      accounts: accounts.success.accounts,
      ...(unreadProviders.length ? { unreadProviders } : {}),
    };
  });

  const publish = (next: ReadonlyArray<C.UsageLimitSourceSnapshot>) =>
    Ref.modify(stateRef, (prev) =>
      samePlainValue(prev, next) ? [false, prev] : [true, next],
    ).pipe(
      Effect.flatMap((changed) =>
        changed ? PubSub.publish(changes, next).pipe(Effect.asVoid) : Effect.void,
      ),
    );

  const lock = yield* Semaphore.make(1);
  // Serialized by `lock`; drops cached snapshots whose config changed and narrows targeted refreshes by origin or `providerInstanceId`.
  const refreshSelected = Effect.fn("UsageLimitSourcesCustom.refreshSelected")(
    function* (target?: { instanceId: C.ProviderInstanceId; endpoint?: string | undefined }) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed((): C.ServerSettings | null => null),
      );
      const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
        ([, c]) => c.enabled,
      );
      const previous = (yield* Ref.get(stateRef)).filter((s) =>
        samePlainValue(readConfigs.get(s.id), settings?.usageLimitSources[s.id]),
      );
      const selected = entries.filter(([id, cfg]) => {
        if (!target) return true;
        if (cfg.kind === "cliproxy")
          return (
            !!target.endpoint && URL.parse(cfg.url)?.origin === URL.parse(target.endpoint)?.origin
          );
        const cached = previous.find((s) => s.id === id);
        return (
          !cached?.quotaAccounts ||
          cached.quotaAccounts.some((a) => a.providerInstanceId === target.instanceId)
        );
      });
      const snaps = yield* Effect.forEach(
        selected,
        ([id, cfg]) => readSource(id as C.UsageLimitSourceId, cfg),
        { concurrency: "unbounded" },
      );
      for (const [id, cfg] of selected) readConfigs.set(id, cfg);
      const updated = keepLastGoodReadings(previous, snaps);
      yield* publish(
        entries.flatMap(
          ([id]) => updated.find((s) => s.id === id) ?? previous.find((s) => s.id === id) ?? [],
        ),
      );
    },
    lock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );

  const consumeResetCredit = Effect.fn("UsageLimitSourcesCustom.consumeResetCredit")(function* (
    input: C.UsageLimitSourceConsumeResetCreditInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
        () => new C.UsageLimitSourceError({ detail: "Could not read hub settings." }),
      ),
    );
    const cfg = settings.usageLimitSources[input.sourceId];
    if (!cfg?.enabled || cfg.kind !== "cliproxy")
      return yield* new C.UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    const key = yield* readKey(cfg);
    if (!key) return yield* new C.UsageLimitSourceError({ detail: missingKeyMsg(cfg) });
    const result = yield* api.consume(
      { url: cfg.url, managementKey: key },
      input.accountId,
      input.creditId,
    );
    const snap = yield* readSource(input.sourceId, cfg);
    readConfigs.set(input.sourceId, cfg);
    yield* publish([...(yield* Ref.get(stateRef)).filter((s) => s.id !== input.sourceId), snap]);
    return result;
  }, lock.withPermits(1));

  yield* (yield* settingsService.subscribeChanges).pipe(
    Stream.map((s) => s.usageLimitSources),
    Stream.changesWith(samePlainValue),
    Stream.runForEach((cfgs) =>
      lock.withPermits(1)(
        Ref.get(stateRef).pipe(
          Effect.flatMap((prev) =>
            publish(
              prev.filter(
                (s) => cfgs[s.id]?.enabled && samePlainValue(cfgs[s.id], readConfigs.get(s.id)),
              ),
            ),
          ),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    refresh: refreshSelected(),
    refreshForInstance: refreshSelected,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const sub = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.make(yield* Ref.get(stateRef)),
            Stream.fromSubscription(sub),
          ).pipe(Stream.changesWith(samePlainValue));
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layerCustom = Layer.effect(UsageLimitSources, makeCustomUsageLimitSources).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

export const layerStartupRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const lifecycle = yield* ServerLifecycleEvents;
    const sources = yield* UsageLimitSources;
    yield* lifecycle.awaitReady.pipe(Effect.andThen(sources.refresh), Effect.forkScoped);
  }),
);

export const refreshInstanceQuota = Effect.fn("UsageLimitSourcesCustom.refreshInstanceQuota")(
  function* (
    instance: ProviderInstance,
    refreshSources?: UsageLimitSources["Service"]["refreshForInstance"],
  ) {
    if (!instance.enabled) return;
    const cur = yield* instance.snapshot.getSnapshot;
    yield* Effect.all(
      [
        instance.snapshot.refreshUsage?.() ?? Effect.void,
        refreshSources?.({ instanceId: instance.instanceId, endpoint: cur.auth.endpoint }) ??
          Effect.void,
      ],
      { concurrency: "unbounded", discard: true },
    );
  },
);

// Keep previous `usageLimits` across snapshot merges that omit them only while enabled and bound to the same authenticated identity.
export const retainedUsageLimitsOnMerge = (
  prev: C.ServerProvider,
  next: C.ServerProvider,
  savedAccount: unknown,
): { readonly usageLimits: NonNullable<C.ServerProvider["usageLimits"]> } | Record<string, never> =>
  next.usageLimits === undefined &&
  prev.usageLimits &&
  next.enabled &&
  (savedAccount ||
    (next.auth.status === "authenticated" &&
      (next.auth.email || next.auth.workspaceId) &&
      next.auth.email?.toLowerCase() === prev.auth.email?.toLowerCase() &&
      next.auth.workspaceId === prev.auth.workspaceId &&
      next.auth.type === prev.auth.type &&
      next.auth.endpoint === prev.auth.endpoint))
    ? { usageLimits: prev.usageLimits }
    : {};

// Refresh matching usage sources (bounded to 5s) before computing `hubPoolResetAt` so rate-limit recovery uses fresh reset timestamps.
export const layerCustomResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      ...(sources.refreshForInstance ? { refreshForInstance: sources.refreshForInstance } : {}),
      resetAt: Effect.fn("UsageLimitResetFallbackCustom.resetAt")(
        function* (driver, endpoint, model, refreshInstanceId) {
          if (refreshInstanceId && sources.refreshForInstance)
            yield* sources
              .refreshForInstance({ instanceId: refreshInstanceId, endpoint })
              .pipe(Effect.timeout("5 seconds"), Effect.ignore);
          return hubPoolResetAt(
            (yield* sources.current).filter((s) => s.origin === endpoint),
            driver,
            model,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
        },
      ),
    };
  }),
);
