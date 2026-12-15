/**
 * Custom Codex native-history, descendant-cleanup, and upstream-socket helpers for `Adapters/CodexAdapter.ts`.
 * Inspects OS TCP sockets (netstat/lsof) to detect active upstream/proxy connections for idle pinning,
 * reads paginated Codex thread snapshots for import/history inspection, and deletes threads with verified
 * sub-agent descendant ancestry checks.
 */

// oxlint-disable-next-line effecttsgo/node-builtin-import -- OS socket inspection uses execFile with windowsHide and a short timeout.
import * as NodeChildProcess from "node:child_process";
import type * as C from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as PA from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type PT = C.OrchestrationV2ProviderThread;
type Endpoint = { readonly host: string; readonly port: number };
type CodexItem = CodexSchema.V2ThreadTurnsListResponse["data"][number]["items"][number];
type ExtractItem<T extends CodexItem["type"]> = Extract<CodexItem, { readonly type: T }>;
const PROXY_KEYS = ["HTTPS", "HTTP", "ALL"].flatMap((k) => [
  `${k}_PROXY`,
  `${k.toLowerCase()}_proxy`,
]);
const normHost = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
const isLoopback = (h: string) =>
  h === "localhost" || h === "::1" || h.startsWith("127.") || h.startsWith("::ffff:127.");
const isPort = (p: number) => Number.isInteger(p) && p > 0 && p <= 65535;
const mapLines = (s: string, fn: (line: string) => Endpoint | null) =>
  s.split(/\r?\n/).flatMap((l) => {
    const r = fn(l);
    return r ? [r] : [];
  });

function parseHostPort(ep: string): Endpoint | null {
  const t = ep.trim();
  const br = t.startsWith("[");
  const sep = br ? t.indexOf("]:") : t.lastIndexOf(":");
  if (sep <= 0) return null;
  const host = br ? t.slice(1, sep) : t.slice(0, sep);
  const port = Number(t.slice(sep + (br ? 2 : 1)));
  return host && isPort(port) ? { host: normHost(host), port } : null;
}

export function extractProxyPorts(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<number> {
  const ports = new Set<number>();
  for (const key of PROXY_KEYS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    try {
      const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
      const p = Number(u.port);
      if (isLoopback(normHost(u.hostname)) && isPort(p)) ports.add(p);
    } catch {}
  }
  return ports;
}

// Treat non-loopback remotes as active upstream traffic; loopback counts only on configured proxy ports.
export function isUpstreamRemote(
  remote: Endpoint,
  filter?: {
    readonly proxyPorts?: ReadonlySet<number>;
    readonly ignoredLoopbackPorts?: ReadonlySet<number>;
  },
): boolean {
  const h = normHost(remote.host);
  if (!h || h === "0.0.0.0" || h === "::" || h === "*") return false;
  if (!isLoopback(h)) return true;
  return (
    !filter?.ignoredLoopbackPorts?.has(remote.port) && filter?.proxyPorts?.has(remote.port) === true
  );
}

export const parseNetstatEstablishedRemotes = (
  stdout: string,
  pid: number,
): ReadonlyArray<Endpoint> =>
  mapLines(stdout, (line) => {
    const p = line.trim().split(/\s+/);
    return p.length >= 5 &&
      p[0]?.toUpperCase() === "TCP" &&
      p[3]?.toUpperCase() === "ESTABLISHED" &&
      p[4] === String(pid)
      ? parseHostPort(p[2] ?? "")
      : null;
  });

export const parseLsofEstablishedRemotes = (stdout: string): ReadonlyArray<Endpoint> =>
  mapLines(stdout, (line) => {
    const m = /->([^\s]+)\s+\(ESTABLISHED\)/.exec(line)?.[1];
    return m ? parseHostPort(m) : null;
  });

const execText = (cmd: string, args: ReadonlyArray<string>): Effect.Effect<string | null> =>
  Effect.callback<string | null>((resume) => {
    const child = NodeChildProcess.execFile(
      cmd,
      [...args],
      { timeout: 1_500, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout) => resume(Effect.succeed(err ? null : stdout)),
    );
    return Effect.sync(() => {
      try {
        child.kill();
      } catch {}
    });
  });

const hasUpstreamTcp = (pid: number, proxyPorts: ReadonlySet<number>): Effect.Effect<boolean> =>
  !Number.isInteger(pid) || pid <= 0
    ? Effect.succeed(false)
    : Effect.gen(function* () {
        const win = (yield* HostProcess.Platform) === "win32";
        const out = yield* win
          ? execText("netstat", ["-ano", "-p", "TCP"])
          : execText("lsof", ["-Pan", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED"]);
        if (out === null) return false;
        const remotes = win
          ? parseNetstatEstablishedRemotes(out, pid)
          : parseLsofEstablishedRemotes(out);
        return remotes.some((r) => isUpstreamRemote(r, { proxyPorts }));
      });

const descendantsPageSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      source: Schema.Struct({
        subAgent: Schema.Struct({
          thread_spawn: Schema.Struct({ parent_thread_id: Schema.String }),
        }),
      }),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});

type CursorPage<T> = { readonly data: ReadonlyArray<T>; readonly nextCursor?: string | null };
// Guards paginated Codex RPC loops against server cursor cycles via a visited-cursor set.
const collectPages = Effect.fn("CodexAdapter.collectPages")(function* <T, E>(
  repeatError: string,
  fetchPage: (cursor: string | null) => Effect.Effect<CursorPage<T>, E>,
) {
  const all: T[] = [];
  const visited = new Set<string | null>();
  let cursor: string | null = null;
  do {
    if (visited.has(cursor)) return yield* Effect.fail(repeatError);
    visited.add(cursor);
    const page: CursorPage<T> = yield* fetchPage(cursor);
    all.push(...page.data);
    cursor = page.nextCursor ?? null;
  } while (cursor !== null);
  return all;
});

const isCodexNotFound = (c: unknown, messages: ReadonlyArray<string>) =>
  typeof c === "object" &&
  c !== null &&
  "_tag" in c &&
  c._tag === "CodexAppServerRequestError" &&
  "code" in c &&
  c.code === -32600 &&
  "errorMessage" in c &&
  typeof c.errorMessage === "string" &&
  messages.includes(c.errorMessage);

export const assertCodexHistoryProfile = (
  driver: C.ProviderDriverKind,
  expected: string | undefined,
  actual: string | undefined,
) =>
  expected !== undefined && expected !== actual
    ? Effect.fail(
        new PA.ProviderAdapterProtocolError({
          driver,
          detail: "The Codex history profile changed.",
        }),
      )
    : Effect.void;

export const makeCodexUpstreamConnectionCheck = (
  pid: number | undefined,
  env: NodeJS.ProcessEnv | undefined,
) =>
  pid === undefined
    ? {}
    : {
        hasActiveUpstreamConnection: hasUpstreamTcp(
          pid,
          extractProxyPorts({ ...process.env, ...env }),
        ),
      };

export const readCodexNativeThreadSnapshot = Effect.fn("CodexAdapter.readNativeThreadSnapshot")(
  function* <E1, E2>(i: {
    readonly driver: C.ProviderDriverKind;
    readonly providerThread: PT;
    readonly fallbackThreadId: C.ThreadId | undefined;
    readonly readHistoryOnly: boolean | undefined;
    readonly historyProfile: string | undefined;
    readonly getNativeThreadId: (pt: PT) => Effect.Effect<string, E1>;
    readonly ensureInitialized: Effect.Effect<unknown, E2>;
    readonly client: Pick<CodexClient.CodexAppServerClient["Service"], "request">;
    readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
    readonly codexTimestamp: (value: number) => DateTime.Utc;
    readonly codexItemStatus: (s: "completed" | "declined" | "failed" | "inProgress") => {
      readonly turnItem: C.OrchestrationV2TurnItem["status"];
    };
    readonly codexFileChangePatch: (changes: ExtractItem<"fileChange">["changes"]) => string;
    readonly webSearchPatterns: (item: ExtractItem<"webSearch">) => ReadonlyArray<string>;
    readonly codexMcpToolOutput: (item: ExtractItem<"mcpToolCall">) => unknown;
    readonly codexDynamicToolOutput: (item: ExtractItem<"dynamicToolCall">) => unknown;
  }) {
    const {
      driver,
      providerThread: inPt,
      readHistoryOnly,
      historyProfile,
      client,
      codexTimestamp,
    } = i;
    const threadId = yield* i.getNativeThreadId(inPt);
    const res = yield* i.ensureInitialized.pipe(
      Effect.andThen(client.request("thread/read", { threadId, includeTurns: !readHistoryOnly })),
      Effect.catchIf(
        (c) =>
          readHistoryOnly === true &&
          isCodexNotFound(c, [
            `no rollout found for thread id ${threadId}`,
            `thread not found: ${threadId}`,
          ]),
        () => Effect.succeed(null),
      ),
    );
    // In readHistoryOnly mode, Codex "not found" maps to an empty historyMissing snapshot rather than an error.
    if (res === null) {
      return {
        providerThread: inPt,
        messages: [],
        runtimeRequests: [],
        ...(historyProfile ? { historyProfile, historyMissing: true as const } : {}),
      } satisfies PA.ProviderAdapterThreadSnapshot;
    }
    const providerThread = {
      ...inPt,
      nativeThreadRef: { driver, nativeId: res.thread.id, strength: "strong" as const },
      updatedAt: codexTimestamp(res.thread.updatedAt),
    };
    if (!readHistoryOnly) {
      return {
        providerThread,
        messages: [],
        runtimeRequests: [],
        providerPayload: res.thread,
      } satisfies PA.ProviderAdapterThreadSnapshot;
    }
    const turns =
      res.thread.historyMode === "paginated"
        ? yield* collectPages("Repeated Codex turn page.", (cursor) =>
            client.request("thread/turns/list", {
              threadId,
              cursor,
              limit: 50,
              sortDirection: "asc",
              itemsView: "full",
            }),
          )
        : (yield* client.request("thread/read", { threadId, includeTurns: true })).thread.turns;

    const historyTools: PA.ProviderHistoryTool[] = [];
    const messages: C.OrchestrationV2ConversationMessage[] = [];
    const reasoningMessageIds: C.MessageId[] = [];
    const nativeCursorByMessage = new Map<string, string>();

    for (const turn of turns) {
      if (turn.status !== "completed") continue;
      let afterMessageId: C.MessageId | undefined;
      const at = codexTimestamp(turn.startedAt ?? res.thread.createdAt);
      for (const item of turn.items) {
        const msgId = i.idAllocator.derive.messageFromProviderItem({
          driver,
          nativeItemId: item.id,
        });
        nativeCursorByMessage.set(msgId, turn.id);
        if (
          item.type === "userMessage" ||
          item.type === "agentMessage" ||
          item.type === "reasoning"
        ) {
          afterMessageId = msgId;
          if (item.type === "reasoning") reasoningMessageIds.push(msgId);
          const text =
            item.type === "agentMessage"
              ? item.text
              : item.type === "reasoning"
                ? (item.summary?.length ? item.summary : (item.content ?? [])).join("\n")
                : item.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
          if (text.trim()) {
            const isUser = item.type === "userMessage";
            messages.push({
              id: msgId,
              threadId: inPt.appThreadId ?? i.fallbackThreadId!,
              nodeId: null,
              runId: null,
              createdBy: isUser ? "user" : "agent",
              creationSource: "provider",
              role: isUser ? "user" : "assistant",
              text,
              attachments: [],
              streaming: false,
              createdAt: at,
              updatedAt: at,
            });
          }
          continue;
        }
        if (!afterMessageId) continue;
        const push = (
          status: C.OrchestrationV2TurnItem["status"],
          detail: PA.ProviderHistoryTool["detail"],
        ) =>
          historyTools.push({ nativeId: item.id, afterMessageId: afterMessageId!, status, detail });
        if (item.type === "commandExecution") {
          push(i.codexItemStatus(item.status).turnItem, {
            type: "command_execution",
            input: item.command,
            ...(item.aggregatedOutput != null && { output: item.aggregatedOutput }),
            ...(item.exitCode != null && { exitCode: item.exitCode }),
          });
        } else if (item.type === "fileChange" && item.changes[0]) {
          const [first] = item.changes;
          push(i.codexItemStatus(item.status).turnItem, {
            type: "file_change",
            fileName: first.path,
            diffStr:
              item.changes.length > 1 || (first.kind.type !== "update" && first.diff.length > 0)
                ? i.codexFileChangePatch(item.changes)
                : first.diff,
          });
        } else if (item.type === "webSearch") {
          push("completed", { type: "web_search", patterns: i.webSearchPatterns(item) });
        } else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") {
          push(i.codexItemStatus(item.status).turnItem, {
            type: "dynamic_tool",
            toolName: item.type === "mcpToolCall" ? `${item.server}.${item.tool}` : item.tool,
            input: item.arguments,
            output:
              item.type === "mcpToolCall"
                ? i.codexMcpToolOutput(item)
                : i.codexDynamicToolOutput(item),
          });
        }
      }
    }
    return {
      providerThread,
      messages,
      reasoningMessageIds,
      runtimeRequests: [],
      ...(res.thread.path ? { transcriptPath: res.thread.path } : {}),
      ...(historyProfile ? { historyProfile } : {}),
      retainedHistoryIds: turns.map((t) => t.id),
      historyTools,
      nativeCursorByMessage,
      providerPayload: { ...res.thread, turns },
    } satisfies PA.ProviderAdapterThreadSnapshot;
  },
);

export function makeCodexNativeHistoryMethods<E>(i: {
  readonly driver: C.ProviderDriverKind;
  readonly ensureInitialized: Effect.Effect<unknown, E>;
  readonly client: Pick<CodexClient.CodexAppServerClient["Service"], "raw">;
}) {
  const mapErr = (detail: string) =>
    Effect.mapError(
      (cause: unknown) => new PA.ProviderAdapterProtocolError({ driver: i.driver, detail, cause }),
    );
  return {
    listNativeDescendants: Effect.fn("CodexAdapter.listNativeDescendants")(function* (
      nativeId: string,
    ) {
      yield* i.ensureInitialized;
      const parents = new Map<string, string>();
      for (const archived of [false, true]) {
        const rows = yield* collectPages("Repeated thread/list cursor.", (cursor) =>
          i.client.raw
            .request("thread/list", {
              ancestorThreadId: nativeId,
              sourceKinds: ["subAgentThreadSpawn"],
              archived,
              limit: 100,
              cursor,
            })
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(descendantsPageSchema))),
        );
        for (const child of rows)
          parents.set(child.id, child.source.subAgent.thread_spawn.parent_thread_id);
      }
      // Walks parent_thread_id pointers back to nativeId (detecting cycles or detached subtrees) so
      // NativeHistoryDeletion never cascades onto unrelated Codex threads.
      for (const child of parents.keys()) {
        const seen = new Set<string>();
        let id: string | undefined = child;
        while (id !== nativeId) {
          if (!id || seen.has(id))
            return yield* Effect.fail("Unverified Codex child session ancestry.");
          seen.add(id);
          id = parents.get(id);
        }
      }
      return [...parents.keys()];
    }, mapErr("Could not list the native session's descendants")),
    deleteNativeHistory: Effect.fn("CodexAdapter.deleteNativeHistory")(function* (
      nativeId: string,
    ) {
      yield* i.ensureInitialized;
      yield* i.client.raw.request("thread/delete", { threadId: nativeId }).pipe(
        Effect.catchIf(
          (e) => isCodexNotFound(e, [`thread not found: ${nativeId}`]),
          () => Effect.void,
        ),
      );
    }, mapErr("Could not delete native session history")),
  };
}
