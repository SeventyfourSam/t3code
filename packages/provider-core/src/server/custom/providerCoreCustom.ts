import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { ProviderAdapterError } from "../ProviderAdapter.ts";
import { resolveUsageLimitsAfterProbe } from "../usageLimits.ts";

export interface ProviderHistoryTool {
  readonly nativeId: string;
  readonly afterMessageId: OrchestrationV2ConversationMessage["id"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly detail:
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
        "type" | "input" | "output" | "exitCode"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
        "type" | "fileName" | "diffStr"
      >
    | Pick<Extract<OrchestrationV2TurnItem, { type: "web_search" }>, "type" | "patterns">
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
        "type" | "toolName" | "input" | "output"
      >;
}

export interface CustomThreadSnapshotFields {
  readonly transcriptPath?: string;
  readonly historyProfile?: string;
  readonly historyMissing?: true;
  readonly retainedHistoryIds?: ReadonlyArray<string>;
  readonly nativeCursorByMessage?: ReadonlyMap<string, string>;
  readonly historyTools?: ReadonlyArray<ProviderHistoryTool>;
}

export interface CustomSessionRuntimeFields {
  readonly listNativeDescendants?: (
    nativeId: string,
  ) => Effect.Effect<ReadonlyArray<string>, ProviderAdapterError>;
  readonly deleteNativeHistory?: (nativeId: string) => Effect.Effect<void, ProviderAdapterError>;
  readonly hasActiveUpstreamConnection?: Effect.Effect<boolean>;
}

export interface CustomProviderAdapterFields {
  readonly historyFilesFor?: (
    nativeId: string,
  ) => { readonly transcript: string; readonly companions?: ReadonlyArray<string> } | undefined;
  readonly deleteStoredSession?: (
    cwd: string,
    nativeId: string,
  ) => Effect.Effect<void, ProviderAdapterError>;
}

export const ClaimStartupQuota = Context.Reference<(instanceId: ProviderInstanceId) => boolean>(
  "t3/provider/ClaimStartupQuota",
  { defaultValue: () => () => false },
);

export const ReadSubscriptionQuota = Context.Reference<boolean>(
  "t3/provider/ReadSubscriptionQuota",
  { defaultValue: () => true },
);

export function usageAccountChanged(
  previous: ServerProvider["auth"],
  next: ServerProvider["auth"],
): boolean {
  const differs = (a: string | undefined, b: string | undefined) =>
    a !== undefined && b !== undefined && a !== b;
  return (
    next.status === "unauthenticated" ||
    differs(next.email?.toLowerCase(), previous.email?.toLowerCase()) ||
    (next.workspaceId !== undefined && next.workspaceId !== previous.workspaceId) ||
    differs(next.type, previous.type) ||
    differs(next.endpoint, previous.endpoint)
  );
}

export function resolveManagedUsageLimits(input: {
  readonly switchedAccount: boolean;
  readonly published: ServerProvider["usageLimits"];
  readonly usageBeforeProbe: ServerProvider["usageLimits"];
  readonly probed: ServerProvider;
  readonly requestedUsage: boolean;
}): ServerProvider["usageLimits"] {
  if (input.switchedAccount || !input.probed.enabled) {
    return input.probed.usageLimits;
  }
  if (!input.requestedUsage && input.probed.usageLimits === undefined) {
    return input.published;
  }
  if (input.probed.usageLimits === undefined && input.published !== input.usageBeforeProbe) {
    return input.published;
  }
  return resolveUsageLimitsAfterProbe({
    published: input.published,
    probed: input.probed.usageLimits,
  });
}

export const runStartupProbeWithQuota = Effect.fn("ManagedProvider.runStartupProbeWithQuota")(
  function* <E1, R1, E2, R2>(input: {
    readonly includeQuota: boolean;
    readonly supportsUsageRefresh?: boolean;
    readonly hasCheckUsageLimits: boolean;
    readonly runBaseCheck: (usage: boolean) => Effect.Effect<unknown, E1, R1>;
    readonly refreshUsage: () => Effect.Effect<unknown, E2, R2>;
  }) {
    yield* input.runBaseCheck(
      input.includeQuota && input.supportsUsageRefresh === true && !input.hasCheckUsageLimits,
    );
    if (input.includeQuota && input.hasCheckUsageLimits) yield* input.refreshUsage();
  },
);
