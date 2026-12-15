import {
  type ProviderInstanceId,
  type ServerProvider,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ServerSettings,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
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

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSourcesCustom.decodeHttpQuotaResponse")(
  function* (response: HttpClientResponse.HttpClientResponse) {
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
        (acc, chunk) => acc + chunk,
      ),
    );
    return yield* decodeHttpQuotaJson(text);
  },
);

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    const before = previous.find((c) => c.id === source.id && c.endpoint === source.endpoint);
    if (!before) return source;
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (
          account.usageLimits.unavailable?.reason !== "probeFailed" ||
          (account.email === undefined && account.workspaceId === undefined)
        ) {
          return account;
        }
        const last = before.accounts.find(
          (c) =>
            c.id === account.id &&
            c.driver === account.driver &&
            c.usageLimits.credentialFingerprint === undefined &&
            c.email === account.email &&
            c.workspaceId === account.workspaceId,
        );
        return last && !last.usageLimits.unavailable
          ? { ...last, models: account.models }
          : account;
      }),
    };
  });
}

function samePlainValue<T>(left: T, right: T): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((v, i) => samePlainValue(v, right[i]))
    );
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  for (const k of Object.keys(a))
    if (!samePlainValue(a[k], Object.hasOwn(b, k) ? b[k] : undefined)) return false;
  for (const k of Object.keys(b)) if (!Object.hasOwn(a, k) && b[k] !== undefined) return false;
  return true;
}

const missingManagementKey = (config: UsageLimitSourceConfig) =>
  typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";

export const makeCustomUsageLimitSources = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const readManagementKey = Effect.fn("UsageLimitSourcesCustom.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    return settingsSecretLiteral(
      (yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config)).managementKey,
    );
  });
  const readConfigs = new Map<string, UsageLimitSourceConfig>();
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  const readSource = Effect.fn("UsageLimitSourcesCustom.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const httpUrl = url && /^https?:$/.test(url.protocol) ? url : undefined;
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && httpUrl
        ? {
            origin: httpUrl.origin,
            endpoint: `${httpUrl.origin}${httpUrl.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
          }
        : {}),
      ...(config.kind === "http" && httpUrl && !httpUrl.search && config.managementKey === ""
        ? { endpoint: `${httpUrl.origin}${httpUrl.pathname}` }
        : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!httpUrl || httpUrl.username || httpUrl.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const req = HttpClientRequest.get(httpUrl).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? req.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : req,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (managementKey.length === 0)
      return { ...base, accounts: [], error: missingManagementKey(config) };
    const accounts = yield* api
      .readAccounts({ url: config.url, managementKey })
      .pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    const { unreadProviders } = accounts.success;
    return {
      ...base,
      accounts: accounts.success.accounts,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
    };
  });

  const publish = Effect.fn("UsageLimitSourcesCustom.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (prev) =>
      samePlainValue(prev, next) ? [false, prev] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  const refreshLock = yield* Semaphore.make(1);
  const refreshSelected = Effect.fn("UsageLimitSourcesCustom.refreshSelected")(
    function* (target?: { instanceId: ProviderInstanceId; endpoint?: string | undefined }) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed((): ServerSettings | null => null),
      );
      const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
        ([, c]) => c.enabled,
      );
      const previous = (yield* Ref.get(stateRef)).filter((s) =>
        samePlainValue(readConfigs.get(s.id), settings?.usageLimitSources[s.id]),
      );
      const selected = entries.filter(([id, config]) => {
        if (!target) return true;
        if (config.kind === "cliproxy") {
          return (
            !!target.endpoint &&
            URL.parse(config.url)?.origin === URL.parse(target.endpoint)?.origin
          );
        }
        const cached = previous.find((s) => s.id === id);
        return (
          !cached?.quotaAccounts ||
          cached.quotaAccounts.some((a) => a.providerInstanceId === target.instanceId)
        );
      });
      const snapshots = yield* Effect.forEach(
        selected,
        ([id, config]) => readSource(id as UsageLimitSourceId, config),
        {
          concurrency: "unbounded",
        },
      );
      for (const [id, config] of selected) readConfigs.set(id, config);
      const updated = keepLastGoodReadings(previous, snapshots);
      yield* publish(
        entries.flatMap(
          ([id]) => updated.find((s) => s.id === id) ?? previous.find((s) => s.id === id) ?? [],
        ),
      );
    },
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );

  const refresh = refreshSelected();
  const consumeResetCredit = Effect.fn("UsageLimitSourcesCustom.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const managementKey = yield* readManagementKey(config);
    if (managementKey.length === 0)
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    const result = yield* api.consume(
      { url: config.url, managementKey },
      input.accountId,
      input.creditId,
    );
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    readConfigs.set(input.sourceId, config);
    yield* publish([...previous.filter((s) => s.id !== input.sourceId), snapshot]);
    return result;
  }, refreshLock.withPermits(1));

  yield* (yield* settingsService.subscribeChanges).pipe(
    Stream.map((s) => s.usageLimitSources),
    Stream.changesWith(samePlainValue),
    Stream.runForEach((configs) =>
      refreshLock.withPermits(1)(
        Ref.get(stateRef).pipe(
          Effect.flatMap((prev) =>
            publish(
              prev.filter(
                (s) =>
                  configs[s.id]?.enabled && samePlainValue(configs[s.id], readConfigs.get(s.id)),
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
    refresh,
    refreshForInstance: refreshSelected,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.make(yield* Ref.get(stateRef)),
            Stream.fromSubscription(subscription),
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
    const current = yield* instance.snapshot.getSnapshot;
    yield* Effect.all(
      [
        instance.snapshot.refreshUsage?.() ?? Effect.void,
        refreshSources?.({ instanceId: instance.instanceId, endpoint: current.auth.endpoint }) ??
          Effect.void,
      ],
      { concurrency: "unbounded", discard: true },
    );
  },
);

export const retainedUsageLimitsOnMerge = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
  savedAccount: unknown,
): { readonly usageLimits: NonNullable<ServerProvider["usageLimits"]> } | Record<string, never> =>
  nextProvider.usageLimits === undefined &&
  previousProvider.usageLimits &&
  nextProvider.enabled &&
  (savedAccount ||
    (nextProvider.auth.status === "authenticated" &&
      (nextProvider.auth.email || nextProvider.auth.workspaceId) &&
      nextProvider.auth.email?.toLowerCase() === previousProvider.auth.email?.toLowerCase() &&
      nextProvider.auth.workspaceId === previousProvider.auth.workspaceId &&
      nextProvider.auth.type === previousProvider.auth.type &&
      nextProvider.auth.endpoint === previousProvider.auth.endpoint))
    ? { usageLimits: previousProvider.usageLimits }
    : {};

export const layerCustomResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      ...(sources.refreshForInstance ? { refreshForInstance: sources.refreshForInstance } : {}),
      resetAt: Effect.fn("UsageLimitResetFallbackCustom.resetAt")(
        function* (driver, endpoint, model, refreshInstanceId) {
          if (refreshInstanceId && sources.refreshForInstance) {
            yield* sources
              .refreshForInstance({ instanceId: refreshInstanceId, endpoint })
              .pipe(Effect.timeout("5 seconds"), Effect.ignore);
          }
          const atEndpoint = (yield* sources.current).filter((s) => s.origin === endpoint);
          return hubPoolResetAt(
            atEndpoint,
            driver,
            model,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
        },
      ),
    };
  }),
);
