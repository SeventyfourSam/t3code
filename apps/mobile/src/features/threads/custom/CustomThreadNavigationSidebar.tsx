/**
 * Custom 3-level mobile navigation drawer tree (Environment -> Project folder -> Thread/Pending)
 * replacing upstream flat grouping in `ThreadNavigationSidebar.tsx`. Uses `buildSidebarHierarchy`
 * and maintains React Compiler compatibility.
 */
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { buildSidebarHierarchy } from "@t3tools/client-runtime/state/sidebar-hierarchy";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { unloadedOlderSettledCount } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { scopedProjectKey, scopedThreadKey } from "../../../lib/scopedEntities";
import { useOlderSettledShelf } from "../../../state/olderSettledShelf";
import * as TL from "../threadList";
import type { useThreadList } from "../useThreadList";

type Leaf = Extract<TL.ThreadListRowItem, { type: "list-thread" | "list-pending" }>;
// Reuses upstream's `"list-show-more"` FlashList item type with a `custom` discriminant so
// `ThreadNavigationSidebar.tsx` can mix custom headers/loaders without altering upstream union types.
type Base<K extends string> = { type: "list-show-more"; custom: K; key: string };
export type Item =
  | (Base<"environment" | "folder"> & { label: string; expanded: boolean })
  | (Base<"more"> & {
      environmentId: EnvironmentId;
      status: "pending" | "failed" | "ready";
      pages: number;
    });

const isLeaf = (i: { readonly type: string }): i is Leaf =>
  i.type === "list-thread" || i.type === "list-pending";

export const isItem = (i: object): i is Item => "custom" in i;

export function equal(a: object, b: object) {
  if (!isItem(a) || !isItem(b) || a.custom !== b.custom || a.key !== b.key) return false;
  return a.custom === "more" && b.custom === "more"
    ? a.status === b.status && a.pages === b.pages
    : a.custom !== "more" &&
        b.custom !== "more" &&
        a.label === b.label &&
        a.expanded === b.expanded;
}

export function useSidebar(
  input: Parameters<typeof useThreadList>[0] & {
    readonly ctx: {
      readonly threads: ReadonlyArray<EnvironmentThreadShell>;
      readonly projects: ReadonlyArray<EnvironmentProject>;
      readonly environments: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
      readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
    };
  },
) {
  const {
    ctx,
    environmentId: envId,
    projectRefs,
    searchQuery,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    queuedThreadKeys,
    selectedThreadKey,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const trimmed = searchQuery.trim();
  const searching = trimmed.length > 0;
  const shelf = useOlderSettledShelf({
    scopes: resolveOlderSettledScopes({
      environmentIds: envId === null ? [...settlementEnvironmentIds] : [envId],
      projectRefs,
    }),
    expanded: true,
    visibleCount: 0,
  });

  const layout = TL.buildThreadListItems({
    threads: input.threads.filter((t) => t.archivedAt === null),
    environmentId: envId,
    projectRefs,
    searchQuery,
    matchedThreadKeys: new Set(input.searchMatches.keys()),
    projectTitleByKey: input.projectTitleByKey,
    environmentLabelById: input.environmentLabelById,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    queuedThreadKeys,
    now: TL.threadListLayoutTime(input),
    snoozedShelfExpanded: true,
    selectedThreadKey,
  });

  const selectedRefs = projectRefs
    ? new Set(projectRefs.map((r) => scopedProjectKey(r.environmentId, r.projectId)))
    : null;
  const scopeOk = (e: EnvironmentId, p: ProjectId) =>
    (envId === null || e === envId) && (!selectedRefs || selectedRefs.has(scopedProjectKey(e, p)));
  const lower = trimmed.toLocaleLowerCase();
  const leaves: Leaf[] = TL.buildThreadListRowItems({
    items: layout.items,
    pendingTasks: input.pendingTasks.filter(
      (t) =>
        scopeOk(t.environmentId, t.projectId) &&
        (!lower || t.title.toLocaleLowerCase().includes(lower)),
    ),
    snoozeLabelNow: `${input.now.slice(0, 16)}:00.000Z`,
    snoozeEnvironmentIds,
    queuedThreadKeys,
    groupHeadings: layout.groupHeadings,
    resolve: messages,
  })
    .filter(isLeaf)
    .map((l) => (l.type === "list-pending" ? { ...l, showPendingDivider: false } : l));

  const sel = selectedThreadKey
    ? ctx.threads.find((t) => scopedThreadKey(t.environmentId, t.id) === selectedThreadKey)
    : undefined;
  const selProj = sel && ctx.projectByKey.get(scopedProjectKey(sel.environmentId, sel.projectId));
  const selFolder = selProj && `folder:${derivePhysicalProjectKey(selProj)}`;
  const selEnv = selProj && `environment:${selProj.environmentId}`;
  const target = selFolder && selectedThreadKey;
  const [revealed, setRevealed] = useState(target);
  // Adjusts collapsed ancestor state synchronously during render when selection changes (React's
  // derived-state pattern) to avoid an extra closed-frame flash and stay React Compiler compatible.
  if (target !== revealed) {
    setRevealed(target);
    if (selFolder && selEnv && (closed.has(selEnv) || closed.has(selFolder))) {
      const next = new Set(closed);
      next.delete(selEnv);
      next.delete(selFolder);
      setClosed(next);
    }
  }

  const items: Array<Leaf | Item> = searching ? [...leaves] : [];
  if (!searching) {
    const folders = ctx.projects.filter((p) => scopeOk(p.environmentId, p.id));
    const dirEnvs = new Set(folders.map((f) => f.environmentId));
    const tree = buildSidebarHierarchy({
      projects: folders,
      environments: new Map(
        ctx.environments
          .filter(
            (e) =>
              (!selectedRefs || dirEnvs.has(e.environmentId)) &&
              (envId === null || e.environmentId === envId),
          )
          .map((e) => [e.environmentId, e.label]),
      ),
      localEnvironmentId: null,
      entries: leaves.map((value) => {
        const src = value.type === "list-pending" ? value.pendingTask : value.item.thread;
        const ts =
          value.type === "list-thread" ? resolveThreadActivityTimestamp(value.item.thread) : null;
        return {
          environmentId: src.environmentId,
          projectId: src.projectId,
          key: value.key,
          activity: Date.parse(ts ?? src.createdAt) || 0,
          value,
        };
      }),
    });
    const pushHdr = (custom: "environment" | "folder", key: string, label: string) =>
      items.push({ type: "list-show-more", custom, key, label, expanded: !closed.has(key) });
    for (const env of tree) {
      const envKey = `environment:${env.id}`;
      pushHdr("environment", envKey, env.label);
      if (closed.has(envKey)) continue;
      const held: EnvironmentThreadShell[] = [];
      for (const folder of env.folders) {
        const fKey = `folder:${folder.key}`;
        pushHdr("folder", fKey, folder.project.title);
        for (const { value } of folder.entries) {
          if (value.type === "list-thread") held.push(value.item.thread);
          if (!closed.has(fKey)) items.push(value);
        }
      }
      const h = shelf.environments.get(env.id);
      if (
        h?.older &&
        (h.pages.status !== "ready" ||
          (h.pages.frontier !== null &&
            unloadedOlderSettledCount({
              scopes: [
                {
                  environmentId: env.id,
                  projectIds: selectedRefs ? env.folders.flatMap((f) => f.projectIds) : null,
                },
              ],
              olderSettled: () => h.older,
              threads: held,
            }) > 0))
      ) {
        items.push({
          type: "list-show-more",
          custom: "more",
          key: `${envKey}:more`,
          environmentId: env.id,
          status: h.pages.status,
          pages: shelf.pages.get(env.id) ?? 0,
        });
      }
    }
  }

  const renderItem = <T extends object>(
    item: T | Item,
    renderUpstream: (args: { readonly item: Exclude<T, Item> }) => ReactNode,
  ): ReactNode => {
    if (!isItem(item)) {
      const row = renderUpstream({ item: item as Exclude<T, Item> });
      return searching ? row : <View className="ms-7">{row}</View>;
    }
    if (item.custom === "more") {
      return (
        <Pressable
          accessibilityRole="button"
          className="ms-4 min-h-10 justify-center px-2"
          disabled={item.status === "pending"}
          onPress={() =>
            item.status === "failed"
              ? shelf.retry()
              : shelf.grow(new Map(shelf.pages).set(item.environmentId, item.pages + 1))
          }
        >
          <Text className="text-sm text-drawer-foreground-muted">
            {item.status === "pending"
              ? gt({ context: "older threads are loading" })`Loading`
              : item.status === "failed"
                ? gt`Could not load older threads. Retry`
                : gt`Load more`}
          </Text>
        </Pressable>
      );
    }
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: item.expanded }}
        className={`min-h-10 flex-row items-center gap-2 px-2${item.custom === "folder" ? " ms-4" : ""}`}
        onPress={() =>
          setClosed((cur) => {
            const next = new Set(cur);
            if (!next.delete(item.key)) next.add(item.key);
            return next;
          })
        }
      >
        <SymbolView
          name={item.expanded ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-drawer-foreground-muted"
        />
        <Text numberOfLines={1} className="flex-1 font-t3-medium text-drawer-foreground">
          {item.label}
        </Text>
      </Pressable>
    );
  };

  return {
    layout: { hiddenSettledCount: 0 },
    items,
    contentOnlyThreadKeys: layout.contentOnlyThreadKeys,
    olderSettledShelf: shelf,
    olderSettledFailed: false,
    renderItem,
  };
}
