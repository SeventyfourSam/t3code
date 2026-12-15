import { useAtomValue } from "@effect/atom-react";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import {
  derivePhysicalProjectKey,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  buildSidebarHierarchy,
  type SidebarEntry,
} from "@t3tools/client-runtime/state/sidebar-hierarchy";
import { createListedThreadGroupsCache } from "@t3tools/client-runtime/state/thread-groups";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import {
  exitThreadSelection,
  IDLE_THREAD_SELECTION,
  type ThreadSelectionState,
} from "@t3tools/client-runtime/state/thread-selection";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { unloadedOlderSettledCount } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { use, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { scopedProjectKey, scopedThreadKey } from "../../../lib/scopedEntities";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { useActiveNewTask } from "../../../state/active-new-task";
import { useProjects } from "../../../state/entities";
import { useOlderSettledShelf } from "../../../state/olderSettledShelf";
import { threadListEnvironmentsAtom } from "../../../state/presentation";
import { ThreadPrDemandProvider } from "../../../state/thread-pr-demand";
import type { ThreadPrPresentation } from "../../../state/thread-pr-presentation";
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../../state/thread-row-permissions";
import { threadRowPermissionsAtom } from "../../../state/thread-row-permissions-atom";
import {
  searchThreadShellsAtom,
  steadyNavigationThreadShellsAtom,
  useThreadListOnScreen,
} from "../../../state/threads";
import {
  useLaunchingThreads,
  usePendingNewTasks,
  type PendingNewTask,
} from "../../../state/use-pending-new-tasks";
import { useSavedEnvironmentLabels } from "../../../state/use-remote-environment-registry";
import { useQueuedThreadKeys } from "../../../state/use-thread-outbox";
import { useWorkspaceState } from "../../../state/workspace";
import { useFabScroll } from "../../home/FabScrollContext";
import {
  buildHomeListFilterMenuItems,
  homeListFilterEnvironments,
} from "../../home/home-list-filter-menu";
import { useHomeListOptions } from "../../home/home-list-options";
import { useAtomValueWhileVisible } from "../../home/home-route-visibility";
import {
  buildHomeProjectScopes,
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
} from "../../home/homeThreadList";
import type { OpenThread } from "../../home/HostPressurePill";
import {
  SwipeableScrollGateProvider,
  useSwipeableScrollGate,
} from "../../home/thread-swipe-actions";
import { ThreadUndoNotice } from "../../home/ThreadUndoNotice";
import { usePendingTaskListActions } from "../../home/usePendingTaskListActions";
import { useThreadListActions } from "../../home/useThreadListActions";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import { useThreadJumpShortcuts } from "../../keyboard/threadKeyboardShortcuts";
import { FLOATING_TABS } from "../../layout/workspace/floating-workspace-tabs";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { WorkspaceListHeader } from "../../layout/workspace/WorkspaceListHeader";
import { WorkspaceSidebarColumn } from "../../layout/workspace/WorkspaceSidebarColumn";
import { useWorkspaceTabControls } from "../../layout/workspace/WorkspaceTabsContext";
import {
  useAndroidFloatingTabs,
  useAppearancePreferences,
} from "../../settings/appearance/AppearancePreferencesProvider";
import { ThreadListPendingRow, ThreadListRow } from "../thread-list-items";
import { useThreadRowProviderInstanceResolver } from "../thread-provider-instance";
import { useThreadRowLayout, useThreadSwipes } from "../thread-row-layout";
import {
  buildThreadListItems,
  buildThreadListRowItems,
  isThreadListRowItem,
  threadListLayoutTime,
  threadListRowsAreEqual,
  type ThreadListRowItem,
} from "../threadList";
import { THREAD_LIST_ROW_LAYOUT } from "../threadListAnimations";
import { useThreadListSelection } from "../ThreadListSelectionBar";
import { requestThreadMessageJump } from "../threadMessageJump";
import { useThreadListNow } from "../use-thread-list-now";
import { useSidebarRowThreadKey } from "../useSidebarRowThreadKey";
import { useThreadListSnoozePresets } from "../useThreadList";
import { useThreadListSearchMatches } from "../useThreadListSearchMatches";

type SidebarLeaf = Extract<ThreadListRowItem, { type: "list-thread" | "list-pending" }>;
type SidebarListItem =
  | SidebarLeaf
  | { type: "environment" | "folder"; key: string; label: string; expanded: boolean }
  | {
      type: "list-show-more";
      key: string;
      environmentId: EnvironmentId;
      status: "pending" | "failed" | "ready";
    };

interface ThreadNavigationSidebarProps {
  readonly width: number;
  readonly visible: boolean;
  readonly selectedThreadKey: string | null;
  readonly onOpenSettings: () => void;
  readonly onOpenEnvironmentSettings: () => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onOpenPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onOpenThread: OpenThread;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly onRequestVisibility: () => void;
  readonly searchQuery: string;
}

const isLeafItem = (item: ThreadListRowItem | SidebarListItem): item is SidebarLeaf =>
  item.type === "list-thread" || item.type === "list-pending";

function sidebarItemsAreEqual(previous: SidebarListItem, item: SidebarListItem): boolean {
  if (isThreadListRowItem(previous) && isThreadListRowItem(item)) {
    return threadListRowsAreEqual(previous, item);
  }
  if (previous.type !== item.type) return false;
  if (previous.type === "list-show-more" && item.type === "list-show-more") {
    return previous.key === item.key && previous.status === item.status;
  }
  return (
    (previous.type === "environment" || previous.type === "folder") &&
    (item.type === "environment" || item.type === "folder") &&
    previous.key === item.key &&
    previous.label === item.label &&
    previous.expanded === item.expanded
  );
}

function buildDirectoryItems(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedRefs: ReadonlySet<string> | null;
  readonly leaves: ReadonlyArray<SidebarLeaf>;
  readonly closed: ReadonlySet<string>;
  readonly shelfEnvironments: ReturnType<typeof useOlderSettledShelf>["environments"];
}): SidebarListItem[] {
  const folders = input.projects.filter(
    (p) =>
      (input.selectedEnvironmentId === null || p.environmentId === input.selectedEnvironmentId) &&
      (!input.selectedRefs || input.selectedRefs.has(scopedProjectKey(p.environmentId, p.id))),
  );
  const directoryEnvIds = new Set(folders.map((folder) => folder.environmentId));
  const tree = buildSidebarHierarchy({
    projects: folders,
    environments: new Map(
      input.environments
        .filter(
          (e) =>
            (!input.selectedRefs || directoryEnvIds.has(e.environmentId)) &&
            (input.selectedEnvironmentId === null ||
              e.environmentId === input.selectedEnvironmentId),
        )
        .map((e) => [e.environmentId, e.label]),
    ),
    localEnvironmentId: null,
    entries: input.leaves.map((item): SidebarEntry<SidebarLeaf> => {
      const source = item.type === "list-pending" ? item.pendingTask : item.item.thread;
      const ts =
        item.type === "list-thread" ? resolveThreadActivityTimestamp(item.item.thread) : null;
      return {
        environmentId: source.environmentId,
        projectId: source.projectId,
        key: item.key,
        activity: Date.parse(ts ?? source.createdAt) || 0,
        value: item,
      };
    }),
  });
  const items: SidebarListItem[] = [];
  for (const env of tree) {
    const key = `environment:${env.id}`;
    items.push({ type: "environment", key, label: env.label, expanded: !input.closed.has(key) });
    if (input.closed.has(key)) continue;
    const heldThreads: EnvironmentThreadShell[] = [];
    for (const folder of env.folders) {
      const folderKey = `folder:${folder.key}`;
      items.push({
        type: "folder",
        key: folderKey,
        label: folder.project.title,
        expanded: !input.closed.has(folderKey),
      });
      for (const { value } of folder.entries) {
        if (value.type === "list-thread") heldThreads.push(value.item.thread);
        if (!input.closed.has(folderKey)) items.push(value);
      }
    }
    const history = input.shelfEnvironments.get(env.id);
    if (
      history?.older &&
      (history.pages.status !== "ready" ||
        (history.pages.frontier !== null &&
          unloadedOlderSettledCount({
            scopes: [
              {
                environmentId: env.id,
                projectIds:
                  input.selectedRefs === null ? null : env.folders.flatMap((f) => f.projectIds),
              },
            ],
            olderSettled: () => history.older,
            threads: heldThreads,
          }) > 0))
    ) {
      items.push({
        type: "list-show-more",
        key: `${key}:more`,
        environmentId: env.id,
        status: history.pages.status,
      });
    }
  }
  return items;
}

export function ThreadNavigationSidebar(props: ThreadNavigationSidebarProps) {
  return (
    <ThreadPrDemandProvider visible={props.visible}>
      <WorkspaceSidebarColumn width={props.width}>
        <ThreadNavigationSidebarPane {...props} />
      </WorkspaceSidebarColumn>
    </ThreadPrDemandProvider>
  );
}

function ThreadNavigationSidebarPane(props: ThreadNavigationSidebarProps) {
  const gt = useGT();
  const messages = useMessages();
  const searchHistory = useThreadSearchHistory(props.onSearchQueryChange);
  const rowLayout = useThreadRowLayout();
  const threadSwipes = useThreadSwipes();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const insets = useSafeAreaInsets();
  const { fabSize } = useAndroidControlSizing();
  const workspace = useWorkspaceTabControls();
  const listRef = useRef<LegendListRef>(null);
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const sidebarScrollGesture = useNativeGesture();

  const projects = useProjects();
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const trimmedSearch = props.searchQuery.trim();
  const searching = trimmedSearch.length > 0;
  useThreadListOnScreen(tabActive && props.visible && !searching);
  const threads = useAtomValueWhileVisible(
    searching ? searchThreadShellsAtom : steadyNavigationThreadShellsAtom,
    tabActive,
  );
  const selectedThreadKey = useSidebarRowThreadKey(props.selectedThreadKey);
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const environmentLabelsById = useSavedEnvironmentLabels();
  const threadListActions = useThreadListActions();
  const [selection, setSelection] = useState<ThreadSelectionState>(IDLE_THREAD_SELECTION);
  const pendingTasks = usePendingNewTasks();
  const launchingThreads = useLaunchingThreads(threads);
  const activeNewTask = useActiveNewTask();
  const queuedThreadKeys = useQueuedThreadKeys();
  const selectDetail = useSelectWorkspaceDetail();
  const { confirmDeletePendingTask } = usePendingTaskListActions((params) =>
    selectDetail({ name: "Thread", params }),
  );
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const environments = homeListFilterEnvironments(
    workspaceEnvironments,
    listEnvironments.machineByEnvironmentId,
  );
  const { options, setSelectedEnvironmentId, setSelectedProjectKey } = useHomeListOptions(
    new Set(environments.map((e) => e.environmentId)),
  );
  const searchEnvironmentIds = workspaceEnvironments
    .filter(
      (e) =>
        e.connectionState === "connected" &&
        (options.selectedEnvironmentId === null ||
          e.environmentId === options.selectedEnvironmentId),
    )
    .map((e) => e.environmentId);

  const projectScopes = buildHomeProjectScopes(
    {
      projects,
      environmentId: options.selectedEnvironmentId,
      projectGroupingMode: options.projectGroupingMode,
    },
    messages,
  );
  const projectFilterOptions = pickableProjectGroups(
    sortHomeProjectScopes({
      scopes: projectScopes,
      threads,
      pendingTasks: [],
      projectSortOrder: "updated_at",
    }),
  ).map((scope) => ({ key: scope.key, label: scope.title }));
  const projectIconFallbacksByKey = homeProjectIconFallbacksByKey(projectScopes);
  const selectedProjectScope = resolveHomeProjectFilterScope(projectScopes, projects, options);
  const {
    search: threadSearch,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  } = useThreadListSearchMatches({
    threads,
    projects,
    environmentLabelsById,
    environmentIds: searchEnvironmentIds,
    projectRefs: selectedProjectScope?.projectRefs ?? null,
    query: props.searchQuery,
  });
  const selectedProjectKey = selectedProjectScope?.key ?? null;
  const projectByKey = new Map(
    projects.map((p) => [scopedProjectKey(p.environmentId, p.id), p] as const),
  );

  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const [noticeClearance, setNoticeClearance] = useState(0);
  const listActive = tabActive && props.visible;
  const settledResetKey = `${options.selectedEnvironmentId ?? "all"}:${selectedProjectKey ?? "all"}:${trimmedSearch}`;
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  const resetSelection = lastSettledResetKey !== settledResetKey;
  if (resetSelection) setLastSettledResetKey(settledResetKey);
  const effectiveSelection =
    (resetSelection || !listActive) && selection.active ? exitThreadSelection() : selection;
  if (effectiveSelection !== selection) setSelection(effectiveSelection);

  const [readListedThreadGroups] = useState(createListedThreadGroupsCache);
  const listedThreadGroups = readListedThreadGroups(launchingThreads);
  const now = useThreadListNow(threads);
  const rowPermissionsByEnvironmentId = useAtomValue(threadRowPermissionsAtom);
  const { locale: snoozeMenuLocale, presetsByEnvironment: resolvedSnoozePresets } =
    useThreadListSnoozePresets(listEnvironments.snoozePresetsByEnvironmentId, now);
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(
    listEnvironments.providersByEnvironmentId,
  );

  const projectRefs = selectedProjectScope?.projectRefs ?? null;
  const scopes = resolveOlderSettledScopes({
    environmentIds:
      options.selectedEnvironmentId === null
        ? [...listEnvironments.settlementEnvironmentIds]
        : [options.selectedEnvironmentId],
    projectRefs,
  });
  const olderSettledShelf = useOlderSettledShelf({ scopes, expanded: true, visibleCount: 0 });
  const layout = buildThreadListItems({
    pendingOrder: null,
    threads: launchingThreads.filter((t) => t.archivedAt === null),
    environmentId: options.selectedEnvironmentId,
    projectRefs,
    searchQuery: props.searchQuery,
    matchedThreadKeys: new Set(threadSearchMatchByKey.keys()),
    ...(searchProjectTitleByKey ? { projectTitleByKey: searchProjectTitleByKey } : {}),
    ...(searchEnvironmentLabelById ? { environmentLabelById: searchEnvironmentLabelById } : {}),
    settlementEnvironmentIds: listEnvironments.settlementEnvironmentIds,
    snoozeEnvironmentIds: listEnvironments.snoozeEnvironmentIds,
    queuedThreadKeys,
    settledLimit: Number.POSITIVE_INFINITY,
    now: threadListLayoutTime({ threads: launchingThreads, now, searchQuery: props.searchQuery }),
    workingShelfEnabled: false,
    workingShelfExpanded: true,
    projectFolders: null,
    snoozedShelfExpanded: true,
    settledShelfExpanded: true,
    selectedThreadKey,
  });
  const contentOnlyThreadKeys = layout.contentOnlyThreadKeys;
  const selectedRefs =
    projectRefs === null
      ? null
      : new Set(projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)));
  const lowerQuery = trimmedSearch.toLocaleLowerCase();
  const filteredPendingTasks = pendingTasks.filter(
    (task) =>
      (options.selectedEnvironmentId === null ||
        task.environmentId === options.selectedEnvironmentId) &&
      (selectedRefs === null ||
        selectedRefs.has(scopedProjectKey(task.environmentId, task.projectId))) &&
      (lowerQuery.length === 0 || task.title.toLocaleLowerCase().includes(lowerQuery)),
  );
  const leaves = buildThreadListRowItems({
    items: layout.items,
    pendingTasks: filteredPendingTasks,
    snoozeLabelNow: `${now.slice(0, 16)}:00.000Z`,
    snoozeEnvironmentIds: listEnvironments.snoozeEnvironmentIds,
    queuedThreadKeys,
    groupHeadings: layout.groupHeadings,
    resolve: messages,
  }).filter(isLeafItem);

  const selectedThread =
    selectedThreadKey === null
      ? undefined
      : threads.find((t) => scopedThreadKey(t.environmentId, t.id) === selectedThreadKey);
  const selectedProject =
    selectedThread &&
    projectByKey.get(scopedProjectKey(selectedThread.environmentId, selectedThread.projectId));
  const selectedFolder = selectedProject && `folder:${derivePhysicalProjectKey(selectedProject)}`;
  const selectedEnvironment = selectedProject && `environment:${selectedProject.environmentId}`;
  const revealedTarget = selectedFolder && selectedThreadKey;
  const [revealedSelection, setRevealedSelection] = useState(revealedTarget);
  if (revealedTarget !== revealedSelection) {
    setRevealedSelection(revealedTarget);
    if (
      selectedFolder &&
      selectedEnvironment &&
      (closed.has(selectedEnvironment) || closed.has(selectedFolder))
    ) {
      const next = new Set(closed);
      next.delete(selectedEnvironment);
      next.delete(selectedFolder);
      setClosed(next);
    }
  }

  const listItems: SidebarListItem[] = searching
    ? [...leaves]
    : buildDirectoryItems({
        projects,
        environments,
        selectedEnvironmentId: options.selectedEnvironmentId,
        selectedRefs,
        leaves,
        closed,
        shelfEnvironments: olderSettledShelf.environments,
      });
  const visibleThreads = listItems.flatMap((item) =>
    item.type === "list-thread" ? [item.item.thread] : [],
  );
  const { selectionMode, selectedThreadKeys, startSelection, toggleSelection, selectionBar } =
    useThreadListSelection({
      selection: effectiveSelection,
      onSelectionChange: setSelection,
      visibleThreads,
      active: listActive,
      now,
      listEnvironments,
      rowPermissionsByEnvironmentId,
      resolvedSnoozePresets,
      queuedThreadKeys,
      actions: threadListActions,
      onBeforeEnterSelection: () => openSwipeableRef.current?.close(),
    });

  const handleSwipeableWillOpen = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current !== methods) {
      openSwipeableRef.current?.close();
      openSwipeableRef.current = methods;
    }
  };
  const handleSwipeableClose = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current === methods) openSwipeableRef.current = null;
  };
  const { onSelectThread, onOpenThreadPullRequests, searchQuery } = props;
  const handleSelectThread = (thread: EnvironmentThreadShell) => {
    const key = threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id });
    const messageId = contentOnlyThreadKeys.has(key)
      ? threadSearchMatchByKey.get(key)?.messageId
      : undefined;
    if (messageId) {
      requestThreadMessageJump(scopedThreadKey(thread.environmentId, thread.id), messageId);
    }
    searchHistory.remember(searchQuery);
    onSelectThread(thread);
    openSwipeableRef.current?.close();
  };
  const handleOpenThreadPullRequests = (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => {
    onOpenThreadPullRequests(thread, pr);
    openSwipeableRef.current?.close();
  };
  const onFabScroll = useFabScroll();
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: onFabScroll,
    onScrollBeginDrag: () => openSwipeableRef.current?.close(),
  });
  const listExtraData = {
    snoozeMenuLocale,
    activeNewTask,
    selectedThreadKey: selectedThreadKey ?? "",
    selectionMode,
    selectedThreadKeys,
    projectByKey,
    projectIconFallbacksByKey,
    environmentLabelsById,
    listEnvironments,
    rowPermissionsByEnvironmentId,
    threadSearchMatchByKey,
    rowLayout,
    threadSwipes,
    listedThreadGroups,
  };
  useThreadJumpShortcuts(listItems.filter(isLeafItem), handleSelectThread, props.onOpenPendingTask);

  const envLabelFor = (environmentId: EnvironmentId) =>
    environmentLabelsById.size > 1 ? (environmentLabelsById.get(environmentId) ?? null) : null;
  const sharedRowProps = {
    pane: "sidebar" as const,
    rowLayout,
    fullSwipeWidth: props.width - 20,
    onSwipeableClose: handleSwipeableClose,
    onSwipeableWillOpen: handleSwipeableWillOpen,
    simultaneousSwipeGesture: sidebarScrollGesture,
  };
  const renderListItem = ({ item }: { readonly item: SidebarListItem }) => {
    let row: ReactNode;
    switch (item.type) {
      case "list-pending": {
        const pendingScopeKey = scopedProjectKey(
          item.pendingTask.environmentId,
          item.pendingTask.projectId,
        );
        row = (
          <ThreadListPendingRow
            {...sharedRowProps}
            pendingTask={item.pendingTask}
            selected={
              activeNewTask?.pendingKey === item.pendingTask.key ||
              (item.pendingTask.kind === "pending" &&
                scopedThreadKey(
                  item.pendingTask.environmentId,
                  item.pendingTask.message.threadId,
                ) === selectedThreadKey)
            }
            project={projectByKey.get(pendingScopeKey) ?? null}
            projectIconFallbacks={projectIconFallbacksByKey.get(pendingScopeKey)}
            environmentLabel={envLabelFor(item.pendingTask.environmentId)}
            environmentMachine={listEnvironments.machineByEnvironmentId.get(
              item.pendingTask.environmentId,
            )}
            showPendingDivider={false}
            onSelectPendingTask={props.onOpenPendingTask}
            onDeletePendingTask={confirmDeletePendingTask}
          />
        );
        break;
      }
      case "list-thread": {
        const thread = item.item.thread;
        const envId = thread.environmentId;
        const threadKey = scopedThreadKey(envId, thread.id);
        const scopeKey = scopedProjectKey(envId, thread.projectId);
        const searchKey = threadSearchMatchKey({ environmentId: envId, threadId: thread.id });
        const perms = rowPermissionsByEnvironmentId.get(envId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
        row = (
          <ThreadListRow
            {...sharedRowProps}
            {...perms}
            threadSwipes={threadSwipes}
            selectionMode={selectionMode}
            multiSelected={selectedThreadKeys.has(threadKey)}
            onStartMultiSelect={startSelection}
            onToggleMultiSelect={toggleSelection}
            onNewThreadOnBranch={props.onNewThreadOnBranch}
            thread={thread}
            variant={item.item.variant}
            outline={item.item.outline}
            groupEnd={item.item.groupEnd}
            groupActive={item.item.groupActive}
            threadGroups={listedThreadGroups}
            hasQueuedMessages={item.hasQueuedMessages}
            snoozed={item.item.snoozed}
            pinned={item.item.pinned}
            wokeAt={item.item.wokeAt}
            snoozePresetMinute={item.snoozePresetMinute}
            resolvedSnoozePresets={
              item.snoozePresetMinute === undefined ? undefined : resolvedSnoozePresets.get(envId)
            }
            snoozeWakeLabelText={item.snoozeWakeLabelText}
            timeLabel={item.timeLabel}
            project={projectByKey.get(scopeKey) ?? null}
            projectIconFallbacks={projectIconFallbacksByKey.get(scopeKey)}
            providerInstance={resolveProviderInstance(thread)}
            providers={listEnvironments.providersByEnvironmentId.get(envId)}
            environmentLabel={envLabelFor(envId)}
            environmentMachine={listEnvironments.machineByEnvironmentId.get(envId)}
            searchMatch={
              contentOnlyThreadKeys.has(searchKey)
                ? threadSearchMatchByKey.get(searchKey)
                : undefined
            }
            searchQuery={threadSearch.query}
            selected={!activeNewTask && threadKey === selectedThreadKey}
            onSelectThread={handleSelectThread}
            onOpenThreadPullRequests={handleOpenThreadPullRequests}
            onDeleteThread={threadListActions.confirmDeleteThread}
            onArchiveThread={threadListActions.archiveThread}
            onRenameThread={threadListActions.renameThread}
            onRegenerateThreadTitle={threadListActions.regenerateThreadTitle}
            titleRegenerationSupported={listEnvironments.titleRegenerationEnvironmentIds.has(envId)}
            settlementSupported={listEnvironments.settlementEnvironmentIds.has(envId)}
            onSettleThread={threadListActions.settleThread}
            snoozeSupported={listEnvironments.snoozeEnvironmentIds.has(envId)}
            snoozePresets={listEnvironments.snoozePresetsByEnvironmentId.get(envId)}
            pinningSupported={listEnvironments.pinningEnvironmentIds.has(envId)}
            autoSettleOptOutSupported={listEnvironments.autoSettleOptOutEnvironmentIds.has(envId)}
            onSnoozeThread={threadListActions.snoozeThread}
            onUnsnoozeThread={threadListActions.unsnoozeThread}
            onUnsettleThread={threadListActions.unsettleThread}
            onPinThread={threadListActions.pinThread}
            onUnpinThread={threadListActions.unpinThread}
            onSetThreadAutoSettle={threadListActions.setThreadAutoSettle}
          />
        );
        break;
      }
      case "environment":
      case "folder":
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: item.expanded }}
            className={
              item.type === "folder"
                ? "ms-4 min-h-10 flex-row items-center gap-2 px-2"
                : "min-h-10 flex-row items-center gap-2 px-2"
            }
            onPress={() =>
              setClosed((current) => {
                const next = new Set(current);
                if (next.has(item.key)) next.delete(item.key);
                else next.add(item.key);
                return next;
              })
            }
          >
            <SymbolView
              name={item.expanded ? "chevron.down" : "chevron.right"}
              size={12}
              tintColor={materialTheme["--color-drawer-foreground-muted"]}
            />
            <Text numberOfLines={1} className="flex-1 font-t3-medium text-drawer-foreground">
              {item.label}
            </Text>
          </Pressable>
        );
      case "list-show-more":
        return (
          <Pressable
            accessibilityRole="button"
            className="ms-4 min-h-10 justify-center px-2"
            disabled={item.status === "pending"}
            onPress={() => {
              if (item.status === "failed") olderSettledShelf.retry();
              else {
                olderSettledShelf.grow(
                  new Map(olderSettledShelf.pages).set(
                    item.environmentId,
                    (olderSettledShelf.pages.get(item.environmentId) ?? 0) + 1,
                  ),
                );
              }
            }}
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
    return searching ? row : <View className="ms-7">{row}</View>;
  };

  const isIos = Platform.OS === "ios";
  const header = (
    <WorkspaceListHeader
      accessibilityLabel={gt`${{ appName: "T3 Code" }}, Threads`}
      onOpenEnvironments={props.onOpenEnvironmentSettings}
      onOpenSettings={props.onOpenSettings}
      search={{
        value: props.searchQuery,
        onChangeText: props.onSearchQueryChange,
        placeholder: gt({ context: "search field placeholder" })`Search`,
        accessibilityLabel: gt`Search threads`,
      }}
      filter={{
        customized: options.selectedEnvironmentId !== null || selectedProjectKey !== null,
        items: buildHomeListFilterMenuItems(
          {
            environments,
            projects: projectFilterOptions,
            selectedEnvironmentId: options.selectedEnvironmentId,
            selectedProjectKey,
            onEnvironmentChange: setSelectedEnvironmentId,
            onProjectChange: setSelectedProjectKey,
            ...(visibleThreads.length > 0 && !selectionMode
              ? { onSelectThreads: () => startSelection() }
              : {}),
          },
          messages,
        ),
      }}
      sidebar={{
        width: props.width,
        visible: props.visible,
        onRequestVisibility: props.onRequestVisibility,
      }}
    />
  );
  const showAddEnvironment =
    !catalogState.isLoadingConnections &&
    !catalogState.hasReadyEnvironment &&
    !catalogState.hasConnectingEnvironment;
  const listEmpty = (
    <View>
      <Text
        className={
          Platform.OS === "android"
            ? "px-4 py-4 text-center text-sm text-drawer-foreground-muted"
            : "px-2 py-4 text-sm text-drawer-foreground-muted"
        }
      >
        {catalogState.isLoadingConnections
          ? gt`Loading threads…`
          : showAddEnvironment
            ? gt`No environments connected`
            : searching
              ? threadSearch.isPending
                ? gt`Searching thread messages…`
                : threadSearch.failed
                  ? gt`Couldn't search thread messages`
                  : gt`No matching threads`
              : selectedProjectScope !== null
                ? gt`No threads in ${{ project: selectedProjectScope.title }}`
                : gt`No threads yet`}
      </Text>
      {showAddEnvironment ? (
        <View className={Platform.OS === "android" ? "self-center" : "px-2"}>
          <Button
            tone="primary"
            size="compact"
            icon="plus"
            label={gt`Add environment`}
            onPress={props.onOpenEnvironmentSettings}
          />
        </View>
      ) : null}
    </View>
  );

  const paddingBottom = isIos
    ? Math.max(noticeClearance, Math.max(insets.bottom, 16) + 16)
    : Math.max(
        noticeClearance - insets.bottom,
        floatingTabsEnabled
          ? (workspace?.bottomClearance ??
              insets.bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + fabSize) - insets.bottom
          : 16,
      );
  const list = (
    <SwipeableScrollGateProvider enabled={swipeEnabled}>
      <GestureDetector gesture={sidebarScrollGesture}>
        {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- NativeScrollView is passed through the iOS-only spread below; Android has no native header to register with. */}
        <AnimatedLegendList
          ref={listRef}
          {...(isIos
            ? {
                renderScrollComponent: NativeScrollView,
                automaticallyAdjustsScrollIndicatorInsets: true,
                contentInsetAdjustmentBehavior: "automatic" as const,
              }
            : {})}
          itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
          data={listItems}
          drawDistance={500}
          estimatedItemSize={64}
          extraData={listExtraData}
          getItemType={(item) =>
            item.type === "list-thread" ? `list-thread:${item.item.variant}` : item.type
          }
          itemsAreEqual={sidebarItemsAreEqual}
          keyExtractor={(item) => item.key}
          renderItem={renderListItem}
          contentContainerStyle={{
            paddingBottom,
            paddingTop: 6,
            ...(isIos ? { paddingHorizontal: 8 } : {}),
          }}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          {...scrollGateHandlers}
          recycleItems
          scrollEventThrottle={16}
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          ListEmptyComponent={listEmpty}
        />
      </GestureDetector>
    </SwipeableScrollGateProvider>
  );
  const undoNotice = (
    <ThreadUndoNotice
      visible={props.visible}
      onOpenThread={props.onOpenThread}
      onClearanceChange={setNoticeClearance}
      selectionBar={selectionBar}
    />
  );

  if (isIos) {
    return (
      <>
        {header}
        <View className="flex-1">
          {list}
          {undoNotice}
        </View>
      </>
    );
  }
  return (
    <View testID="thread-navigation-sidebar" className="flex-1 bg-header">
      <View
        className="flex-1"
        style={{
          marginHorizontal: 4,
          paddingBottom: insets.bottom,
          backgroundColor: materialTheme["--color-drawer"],
          borderTopLeftRadius: 28,
          borderTopRightRadius: 28,
          overflow: "hidden",
        }}
      >
        {listItems.length === 0 ? (
          <View className="flex-1 items-center justify-center">{listEmpty}</View>
        ) : (
          list
        )}
      </View>
      {header}
      {undoNotice}
    </View>
  );
}
