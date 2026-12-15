import {
  type ProviderInstanceId,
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
      Stream.mapEffect((chunk) => {
        bytes += chunk.byteLength;
        return bytes > 1024 * 1024
          ? Effect.fail(
              new HttpClientError.DecodeError({
                request: response.request,
                response,
                description: "HTTP quota response exceeds 1 MiB.",
              }),
            )
          : Effect.succeed(chunk);
      }),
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
    const before = previous.find(
      (candidate) => candidate.id === source.id && candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = before.accounts.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            candidate.usageLimits.credentialFingerprint === undefined &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        if (!last || last.usageLimits.unavailable) return account;
        return { ...last, models: account.models };
      }),
    };
  });
}

function samePlainValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => samePlainValue(value, right[index]));
  }
  const before = left as Record<string, unknown>;
  const after = right as Record<string, unknown>;
  for (const key of Object.keys(before)) {
    if (!samePlainValue(before[key], Object.hasOwn(after, key) ? after[key] : undefined)) {
      return false;
    }
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key) && after[key] !== undefined) return false;
  }
  return true;
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

export const makeCustomUsageLimitSources = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const readManagementKey = Effect.fn("UsageLimitSourcesCustom.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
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
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
        ? {
            origin: url.origin,
            endpoint: `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
          }
        : {}),
      ...(config.kind === "http" &&
      url &&
      /^https?:$/.test(url.protocol) &&
      !url.search &&
      config.managementKey === ""
        ? { endpoint: `${url.origin}${url.pathname}` }
        : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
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
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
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
    const changed = yield* Ref.modify(stateRef, (previous) =>
      samePlainValue(previous, next) ? [false, previous] : [true, next],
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
        ([, config]) => config.enabled,
      );
      const previous = (yield* Ref.get(stateRef)).filter((source) =>
        samePlainValue(readConfigs.get(source.id), settings?.usageLimitSources[source.id]),
      );
      const selected = entries.filter(([id, config]) => {
        if (!target) return true;
        if (config.kind === "cliproxy") {
          return (
            !!target.endpoint &&
            URL.parse(config.url)?.origin === URL.parse(target.endpoint)?.origin
          );
        }
        const cached = previous.find((source) => source.id === id);
        return (
          !cached?.quotaAccounts ||
          cached.quotaAccounts.some((account) => account.providerInstanceId === target.instanceId)
        );
      });
      const snapshots = yield* Effect.forEach(
        selected,
        ([id, config]) => readSource(id as UsageLimitSourceId, config),
        { concurrency: "unbounded" },
      );
      for (const [id, config] of selected) readConfigs.set(id, config);
      const updated = keepLastGoodReadings(previous, snapshots);
      yield* publish(
        entries.flatMap(
          ([id]) =>
            updated.find((source) => source.id === id) ??
            previous.find((source) => source.id === id) ??
            [],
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
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    const result = yield* api.consume(
      { url: config.url, managementKey },
      input.accountId,
      input.creditId,
    );
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    readConfigs.set(input.sourceId, config);
    yield* publish([...previous.filter((source) => source.id !== input.sourceId), snapshot]);
    return result;
  }, refreshLock.withPermits(1));

  yield* (yield* settingsService.subscribeChanges).pipe(
    Stream.map((settings) => settings.usageLimitSources),
    Stream.changesWith((previous, next) => samePlainValue(previous, next)),
    Stream.runForEach((configs) =>
      refreshLock.withPermits(1)(
        Ref.get(stateRef).pipe(
          Effect.flatMap((previous) =>
            publish(
              previous.filter(
                (source) =>
                  configs[source.id]?.enabled &&
                  samePlainValue(configs[source.id], readConfigs.get(source.id)),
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
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changesWith((previous, next) => samePlainValue(previous, next)),
          );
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

export const layerCustomResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      ...(sources.refreshForInstance ? { refreshForInstance: sources.refreshForInstance } : {}),
      resetAt: Effect.fn("UsageLimitResetFallbackCustom.resetAt")(
        function* (driver, endpoint, model, refreshInstanceId) {
          const atEndpoint = Effect.map(sources.current, (current) =>
            current.filter((source) => source.origin === endpoint),
          );
          if (refreshInstanceId && sources.refreshForInstance) {
            yield* sources
              .refreshForInstance({ instanceId: refreshInstanceId, endpoint })
              .pipe(Effect.timeout("5 seconds"), Effect.ignore);
          }
          return hubPoolResetAt(
            yield* atEndpoint,
            driver,
            model,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
        },
      ),
    };
  }),
);
