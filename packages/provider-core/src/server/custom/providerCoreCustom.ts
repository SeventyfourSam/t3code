import type * as C from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { ProviderAdapterError } from "../ProviderAdapter.ts";
import { resolveUsageLimitsAfterProbe } from "../usageLimits.ts";

type Item<T extends C.OrchestrationV2TurnItem["type"]> = Extract<
  C.OrchestrationV2TurnItem,
  { type: T }
>;

export interface ProviderHistoryTool {
  readonly nativeId: string;
  readonly afterMessageId: C.OrchestrationV2ConversationMessage["id"];
  readonly status: C.OrchestrationV2TurnItem["status"];
  readonly detail:
    | Pick<Item<"command_execution">, "type" | "input" | "output" | "exitCode">
    | Pick<Item<"file_change">, "type" | "fileName" | "diffStr">
    | Pick<Item<"web_search">, "type" | "patterns">
    | Pick<Item<"dynamic_tool">, "type" | "toolName" | "input" | "output">;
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

export const ClaimStartupQuota = Context.Reference<(instanceId: C.ProviderInstanceId) => boolean>(
  "t3/provider/ClaimStartupQuota",
  { defaultValue: () => () => false },
);
export const ReadSubscriptionQuota = Context.Reference<boolean>(
  "t3/provider/ReadSubscriptionQuota",
  { defaultValue: () => true },
);

const differs = (a?: string, b?: string) => a !== undefined && b !== undefined && a !== b;

export const usageAccountChanged = (
  prev: C.ServerProvider["auth"],
  next: C.ServerProvider["auth"],
) =>
  next.status === "unauthenticated" ||
  differs(next.email?.toLowerCase(), prev.email?.toLowerCase()) ||
  (next.workspaceId !== undefined && next.workspaceId !== prev.workspaceId) ||
  differs(next.type, prev.type) ||
  differs(next.endpoint, prev.endpoint);

export function resolveManagedUsageLimits(
  switchedAccount: boolean,
  published: C.ServerProvider["usageLimits"],
  usageBeforeProbe: C.ServerProvider["usageLimits"],
  probed: C.ServerProvider,
  requestedUsage: boolean,
): C.ServerProvider["usageLimits"] {
  if (switchedAccount || !probed.enabled) return probed.usageLimits;
  if (probed.usageLimits === undefined && (!requestedUsage || published !== usageBeforeProbe)) {
    return published;
  }
  return resolveUsageLimitsAfterProbe({ published, probed: probed.usageLimits });
}
