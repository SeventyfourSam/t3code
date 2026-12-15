import { useAtomValue } from "@effect/atom-react";
import { DndContext, useSensor, useSensors } from "@dnd-kit/core";
import { type AnyRouter, type HistoryState, useMatches, useRouter } from "@tanstack/react-router";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  memberIconFallbacks,
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { buildSidebarHierarchy } from "@t3tools/client-runtime/state/sidebar-hierarchy";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import {
  filterVisibleThreadListThreads,
  searchThreadList,
} from "@t3tools/client-runtime/state/thread-list";
import {
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { type M, msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, MonitorIcon, PlusIcon, ServerIcon } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { registerAdvanceToNextThread } from "~/advanceToNextThread";
import { isCommandPaletteOpen, openCommandPalette } from "~/commandPaletteBus";
import { DraftId, useComposerDraftStore, usePromotingDraftThreadKeys } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { writeTextToClipboard, type ClipboardTarget } from "~/hooks/useCopyToClipboard";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { useClientSettings } from "~/hooks/useSettings";
import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  canTurnThreadIntoProject,
  useAcknowledgeThreadWoke,
  useThreadActions,
} from "~/hooks/useThreadActions";
import { configuredHostedAppUrl } from "~/hostedPairing";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "~/keybindings";
import { startNewThreadFromContext } from "~/lib/chatThreadActions";
import { copyThreadReference } from "~/lib/copyThreadReference";
import { discardComposerDraft } from "~/lib/discardComposerDraft";
import { onNavigationBlocked } from "~/lib/navigationBlockers";
import { attachSidebarTree } from "~/lib/sidebarTree";
import { cn, isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "~/settleAndAdvance";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "~/shortcuts/dispatcher";
import { useSidebarPendingFileDropStore } from "~/sidebarPendingFileDropStore";
import {
  getSidebarProjectSettingsKey,
  projectGroupsSpanEnvironments,
  resolveSidebarProjectScope,
  type SidebarProjectSnapshot,
} from "~/sidebarProjectGrouping";
import {
  readEnvironmentThreadGroupsEnabled,
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import { useThreadSearch } from "~/state/queries";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { openThreadHandoffDialog, readCanMoveThreads } from "~/state/threadHandoff";
import { threadEnvironment } from "~/state/threads";
import { canMoveThreadWorkspace, openThreadWorkspaceDialog } from "~/state/threadWorkspace";
import { threadTriagePermitted, useOrchestrationCommand } from "~/state/use-orchestration-command";
import { popOutThread } from "~/threadPopoutActions";
import { closeThreadPopout, isThreadPoppedOut, threadPopoutsSupported } from "~/threadPopoutStore";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "~/threadRoutes";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "~/threadSelectionStore";
import type { Project, SidebarThreadSummary } from "~/types";
import { useUiStateStore } from "~/uiStateStore";
import { canShareWithGuestAtom } from "../../chat/guestShareAvailability";
import { openGuestShareDialog } from "../../chat/guestShareDialogState";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "../../chat/threadContextDrag";
import { findForMessageMatch, openThreadFindOnQuery } from "../../chat/threadFindStore";
import { requestCustomSnooze } from "../../customSnoozeDialogStore";
import { sidebarProviderEntriesAtom } from "../../Sidebar";
import {
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  resolveAdjacentThreadId,
  resolveScopedNewThreadProjectRef,
  resolveSidebarSweepKeys,
  shouldCreateNewThreadInCurrentProject,
  shouldNavigateAfterThreadPark,
  sidebarThreadKeyAtY,
  threadShortcutContext,
  useSnoozeWakeClock,
  useThreadJumpHintsVisible,
  type SidebarSection,
} from "../../Sidebar.logic";
import { SidebarPointerSensor } from "../../Sidebar.pointer";
import { createSidebarShiftGuard } from "../../Sidebar.shiftGuard";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "../../Sidebar.snooze";
import {
  buildDraftActionMenuItems,
  buildGroupMenuItems,
  buildSidebarThreadMenuItems,
  canMarkLatestRunUnread,
  isThreadTriageAction,
  joinMenuGroups,
  threadActionRequiresOperate,
} from "../../threadActionMenu.logic";
import {
  joinableGroups,
  openThreadGroupDialog,
  ungrouped,
  useSetThreadGroups,
} from "../../ThreadGroupDialog";
import { titleRegenerationToast } from "../../threadTitleRegenerationToast";
import { SidebarContent, SidebarGroup, useSidebarMobile } from "../../ui/sidebar";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { isSidebarUtilityPage } from "../mainAppLocation";
import {
  resolveSidebarRouteReveal,
  useActiveRowReveal,
  type SidebarRouteReveal,
} from "../routeReveal";
import { SidebarChromeFooter, SidebarChromeHeader } from "../SidebarChrome";
import { useDraftTerminalLabels, useSidebarDrafts } from "../SidebarDraftBlock";
import { SidebarFolderDrop } from "../SidebarFolderDrop";
import { sidebarFolderRowId } from "../SidebarProjectFolderHeader";
import { SidebarProjectScopeMenu } from "../SidebarProjectScopeMenu";
import { resolveSidebarRowLayout } from "../sidebarRowLayout";
import { SidebarThreadHeader } from "../SidebarThreadHeader";
import {
  SidebarSearchResultRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "../SidebarThreadRow";
import { CustomDraggableThreadRow as DraggableThreadRow } from "./CustomDraggableThreadRow";
import { SidebarDraftBlock } from "./CustomSidebarDraftBlock";
import { SidebarProjectFolderHeader } from "./CustomSidebarProjectFolderHeader";
import { SIDEBAR_PROJECT_PAGE_SIZE, SidebarProjectHistory } from "./SidebarProjectHistory";

let nextFileDropNavigationId = 0;

const SIDEBAR_DRAG_DISTANCE = 6;
const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const BRANCH_CLIPBOARD_TARGET: ClipboardTarget = {
  target: "branch name",
  unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
  failureMessage: msg("Failed to copy branch name to the clipboard."),
};

const threadShellKey = (thread: Pick<SidebarThreadSummary, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

const resolveSidebarThreadSection = (input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
}): SidebarSection =>
  input.snoozed ? "snoozed" : input.settled ? "settled" : input.pinned ? "pinned" : "active";

const findProjectGroup = (
  projectGroups: readonly SidebarProjectSnapshot[],
  environmentId: string,
  projectId: string,
) =>
  projectGroups.find((group) =>
    group.memberProjectRefs.some(
      (ref) => ref.environmentId === environmentId && ref.projectId === projectId,
    ),
  );

function useSidebarLookups() {
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useServerConfigs();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjectRefs.map(
        (project) => [`${project.environmentId}:${project.projectId}`, group.displayName] as const,
      ),
    ),
  );
  const projectIconFallbacksByKey = new Map(
    buildProjectGroups({
      projects,
      settings: groupingSettings,
      preferredEnvironmentId: primaryEnvironmentId,
      groupScratchProjects: true,
    }).flatMap((group) => {
      const members = group.members.map((member) => member.project);
      return members.flatMap((member) => {
        const fallbacks = memberIconFallbacks(members, group.representative, member);
        return fallbacks.length > 0
          ? [[`${member.environmentId}:${member.id}`, fallbacks] as const]
          : [];
      });
    }),
  );
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  };
}

const canOperateThreads = (
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
) =>
  threads.every((thread) =>
    triage
      ? threadTriagePermitted(thread.environmentId)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
  m: M,
): boolean {
  if (canOperateThreads(threads, triage)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const gt = useGT();
  const messages = useMessages();
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  } = useSidebarLookups();
  const delegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const threadPopoutWindowsEnabled = useClientSettings((s) => s.threadPopoutWindowsEnabled);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const folderRowsMultiline = useClientSettings((s) => s.boringSidebarMultilineRows);
  const storedRowLayout = useClientSettings((s) => s.sidebarRowLayout);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    confirmAndUnpinThread,
    turnThreadIntoProject,
    markThreadUnread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const newThreadContext = useHandleNewThread();
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  const routeUtilityPathname = useMatches({
    select: (matches) =>
      matches.find((match) => isSidebarUtilityPage(match.pathname))?.pathname ?? null,
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const persistedProjectScopeKeys = useUiStateStore((s) => s.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((s) => s.setSidebarProjectScopeKeys);
  const expanded = useUiStateStore((s) => s.projectExpandedById);
  const setExpanded = useUiStateStore((s) => s.setProjectExpanded);
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const { canPinProjectGroup: canPinProject, setProjectGroupPinned } = useProjectPin();
  const setThreadGroups = useSetThreadGroups();

  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const [scrollActiveSearchResult, setScrollActiveSearchResult] = useState(true);
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const [limits, setLimits] = useState<Record<string, { rows: number; pages: number }>>({});
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);

  const projectGroupsRef = useRef(projectGroups);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const renamingOriginalTitleRef = useRef("");
  const parkingKeysRef = useRef({ settle: new Set<string>(), snooze: new Set<string>() });
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);

  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;

  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  const showErrorToast = (title: string, error: unknown) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
      }),
    );
  const reportCommandFailure = (
    result: Parameters<typeof isAtomCommandInterrupted>[0],
    title: string,
  ) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      showErrorToast(title, squashAtomCommandFailure(result));
    }
  };
  const copyText = (value: string, errorTitle: string, target?: ClipboardTarget) => {
    void writeTextToClipboard(value, target).catch((error) => showErrorToast(errorTitle, error));
  };
  const confirmDialog = async (
    api: NonNullable<ReturnType<typeof readLocalApi>>,
    message: string,
    options?: { variant?: "destructive" },
  ) => {
    const confirmed = await settlePromise(() => api.dialogs.confirm(message, options));
    return confirmed._tag === "Success" && Boolean(confirmed.value);
  };
  const resolveSnoozeChoice = async (
    choice: string,
    snoozePresets: readonly SnoozePreset[],
    environmentId: EnvironmentThreadShell["environmentId"],
  ) =>
    choice === "snooze:custom"
      ? requestCustomSnooze()
      : pickSnoozePreset(
          snoozePresets,
          choice.slice("snooze:".length),
          timestampFormat,
          environmentId,
          messages,
        );

  const openAddProjectCommandPalette = useStableCallback(() => {
    closeMobile();
    openCommandPalette({ open: "add-project" });
  });
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  const setProjectScopeKeys = useStableCallback((keys: readonly string[]) => {
    clearSelection();
    setPersistedProjectScopeKeys(keys);
    sidebarContentRef.current?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
  });
  const scopeGroups = pickableProjectGroups(projectGroups);
  const {
    projectScopeKeys: chosenProjectScopeKeys,
    projectGroups: chosenProjectGroups,
    scopedProjectKeys: chosenScopeProjectKeys,
  } = resolveSidebarProjectScope({
    groups: projectGroups,
    keys: persistedProjectScopeKeys,
    settings: projectGroupingSettings,
    canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
  });
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  const threads = useQuietThreadShells(isSearchingThreads);
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;
  const routeRevealKey =
    routeRowThreadKey ??
    (routeTarget?.kind === "draft"
      ? `draft:${routeTarget.draftId}`
      : routeUtilityPathname === null
        ? null
        : `page:${routeUtilityPathname}`);

  const { widensScope: revealWidensScope } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRevealKey,
    routeKeyInPlace,
    isSearching: isSearchingThreads,
    scopedProjectKeys: chosenScopeProjectKeys,
    delegatedUnderParent,
    findThread: (key) =>
      key === routeRowThreadKey
        ? threads.find((candidate) => threadShellKey(candidate) === key)
        : undefined,
  });
  const projectScopeKeys = revealWidensScope ? [] : chosenProjectScopeKeys;
  const toggleProjectScopeKey = useStableCallback((key: string) =>
    setProjectScopeKeys(
      projectScopeKeys.includes(key)
        ? projectScopeKeys.filter((candidate) => candidate !== key)
        : [...projectScopeKeys, key],
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's widened project scope back to the persisted sidebar scope and clears selection
  useEffect(() => {
    if (!revealWidensScope) return;
    clearSelection();
    setPersistedProjectScopeKeys([]);
  }, [clearSelection, revealWidensScope, setPersistedProjectScopeKeys]);
  const revealActiveRow = useActiveRowReveal(routeReveal, routeRevealKey, routeKeyInPlace);
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const rowLayout = resolveSidebarRowLayout(storedRowLayout);
  const scopedProjectGroups = revealWidensScope ? [] : chosenProjectGroups;
  const scopedProjectRefs = scopedProjectGroups.flatMap((project) => project.memberProjectRefs);
  const scopedProjectKeys = revealWidensScope ? null : chosenScopeProjectKeys;
  const searchEnvironmentLabels =
    environmentLabelById.size > 1
      ? Object.fromEntries(
          connectedEnvironmentIds.flatMap((environmentId) => {
            const label = environmentLabelById.get(environmentId);
            return label === undefined ? [] : [[environmentId, label]];
          }),
        )
      : undefined;
  const threadSearch = useThreadSearch(connectedEnvironmentIds, threadSearchQuery, {
    ...(scopedProjectGroups.length === 0
      ? {}
      : { projectIdsByEnvironment: groupProjectIdsByEnvironment(scopedProjectRefs) }),
    ...(searchEnvironmentLabels === undefined
      ? {}
      : { environmentLabels: searchEnvironmentLabels }),
  });
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      closeMobile();
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const startThreadInProjectFolder = useStableCallback((project: Project) => {
    closeMobile();
    void handleNewThread(scopeProjectRef(project.environmentId, project.id));
  });
  const handleProjectFolderContextMenu = useStableCallback(
    (project: Project, position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      const group = findProjectGroup(projectGroupsRef.current, project.environmentId, project.id);
      if (!api || !group) return;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: gt`New thread` },
              { id: "copy-path", label: gt`Copy path` },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt`Unpin project`, icon: "pin-off" }
                      : { id: "pin", label: gt`Pin project`, icon: "pin" },
                  ]
                : []),
              { id: "project-settings", label: gt`Project settings`, icon: "settings" },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        if (clicked.value === "new-thread") startThreadInProjectFolder(project);
        else if (clicked.value === "copy-path")
          copyText(project.workspaceRoot, gt`Failed to copy path`);
        else if (clicked.value === "pin" || clicked.value === "unpin")
          setProjectGroupPinned(group, clicked.value === "pin");
        else if (clicked.value === "project-settings")
          openProjectSettings(group, scopeProjectRef(project.environmentId, project.id));
      })();
    },
  );

  const searchableThreads = filterVisibleThreadListThreads(listedThreads, {
    scopedProjectKeys,
    delegatedUnderParent,
  });
  const minute = useNowMinute();
  const wake = useSnoozeWakeClock(searchableThreads);
  const snoozeNow = new Date(Math.max(Date.parse(minute + ":00Z") || 0, wake)).toISOString();
  const threadByKey = new Map(searchableThreads.map((thread) => [threadShellKey(thread), thread]));
  const sectionByThreadKey = new Map(
    searchableThreads.map((thread) => [
      threadShellKey(thread),
      resolveSidebarThreadSection({
        snoozed:
          serverConfigs.has(thread.environmentId) && effectiveSnoozed(thread, { now: snoozeNow }),
        settled: serverConfigs.has(thread.environmentId) && thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      }),
    ]),
  );

  const searchCandidates = isSearchingThreads
    ? filterSearchableThreads(searchableThreads)
    : searchableThreads;
  const searchProjectTitleOf = (thread: EnvironmentThreadShell) => {
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    return project && !project.isScratch ? project.title : null;
  };
  const searchEnvironmentLabelOf =
    environmentLabelById.size > 1
      ? (thread: EnvironmentThreadShell) => environmentLabelById.get(thread.environmentId) ?? null
      : undefined;
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchCandidates.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread
              ? threadSearchSubject(
                  thread,
                  searchProjectTitleOf(thread),
                  searchEnvironmentLabelOf?.(thread),
                )
              : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
    { locked: searchHighlightKey !== null || threadSearch.isSettled },
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    searchThreadList(searchCandidates, threadSearchQuery, new Set(messageOrder.keys), undefined, {
      projectTitleOf: searchProjectTitleOf,
      ...(searchEnvironmentLabelOf === undefined
        ? {}
        : { environmentLabelOf: searchEnvironmentLabelOf }),
      titleLimit: 50,
    });
  const threadSearchResults = [...threadTitleResults, ...threadContentResults];
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const threadSearchResultKeys = threadSearchResults.map(threadShellKey);
  const searchHighlightIndex =
    searchHighlightKey === null ? 0 : threadSearchResultKeys.indexOf(searchHighlightKey);
  const activeSearchResultIndex = Math.max(0, searchHighlightIndex);
  if (searchHighlightIndex < 0 && !scrollActiveSearchResult) setScrollActiveSearchResult(true);
  const setActiveSearchResultIndex = (index: number | ((index: number) => number)) =>
    setSearchHighlightKey(
      threadSearchResultKeys[
        typeof index === "function" ? index(activeSearchResultIndex) : index
      ] ?? null,
    );

  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
  );
  const draftSessions = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftIdByRowKey = new Map<string, DraftId>(
    draftIds.map((id) => [`draft:${id}`, id] as const),
  );
  const routeDraftRowKey = `draft:${routeDraftIdForRows}` as const;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;
  const inScopeProjects =
    scopedProjectKeys === null
      ? projects
      : projects.filter((project) =>
          scopedProjectKeys.has(`${project.environmentId}:${project.id}`),
        );
  const tree = buildSidebarHierarchy<EnvironmentThreadShell | DraftId>({
    projects: inScopeProjects,
    environments:
      scopedProjectKeys === null
        ? environmentLabelById
        : new Map(
            inScopeProjects.map((project) => [
              project.environmentId,
              environmentLabelById.get(project.environmentId) ?? project.environmentId,
            ]),
          ),
    localEnvironmentId,
    entries: [
      ...searchableThreads.map((thread) => ({
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        key: threadShellKey(thread),
        activity: Date.parse(resolveThreadActivityTimestamp(thread) ?? thread.createdAt) || 0,
        value: thread,
      })),
      ...draftIds.flatMap((id) => {
        const draft = draftSessions[id];
        return draft
          ? [
              {
                environmentId: draft.environmentId,
                projectId: draft.projectId,
                key: `draft:${id}`,
                activity: Date.parse(draft.createdAt) || 0,
                value: id,
              },
            ]
          : [];
      }),
    ],
  });
  const routeProject = routeThreadRef ? threadByKey.get(routeRowThreadKey ?? "") : routeDraftThread;
  const routeFolder =
    routeProject && projectByKey.get(`${routeProject.environmentId}:${routeProject.projectId}`);
  const revealFolder = routeFolder && sidebarFolderRowId(derivePhysicalProjectKey(routeFolder));
  const revealEnvironment = routeFolder && `environment:${routeFolder.environmentId}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigation from search, history or the palette reveals the destination's ancestors once
  useLayoutEffect(() => {
    if (routeRowKey && revealEnvironment && revealFolder)
      setExpanded([revealEnvironment, revealFolder], true);
  }, [routeRowKey, revealEnvironment, revealFolder, setExpanded]);

  const visibleTree = tree.map((environment) => {
    const key = `environment:${environment.id}`;
    const open = expanded[key] ?? true;
    const folders = !open
      ? []
      : environment.folders.map((folder) => {
          const rowId = sidebarFolderRowId(folder.key);
          const folderOpen = expanded[rowId] ?? true;
          const limit = limits[rowId]?.rows ?? SIDEBAR_PROJECT_PAGE_SIZE;
          const rows = !folderOpen
            ? []
            : folder.entries.filter((entry, i) => i < limit || entry.key === routeRowKey);
          return { ...folder, rowId, open: folderOpen, rows };
        });
    return { ...environment, key, open, folders };
  });
  const orderedRowKeys = isSearchingThreads
    ? threadSearchResultKeys
    : visibleTree.flatMap((env) =>
        env.folders.flatMap((folder) => folder.rows.map((row) => row.key)),
      );
  const orderedThreadKeys = orderedRowKeys.filter((key) => threadByKey.has(key));
  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  const threadByKeyRef = useRef(threadByKey);
  const sectionByThreadKeyRef = useRef(sectionByThreadKey);

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef, state?: HistoryState) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) clearSelection();
    closeMobile();
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
      ...(state ? { state } : {}),
    });
  };
  const navigateToDraft = (draftId: DraftId) => {
    clearSelection();
    closeMobile();
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  const handleThreadFileDrop = async (threadRef: ScopedThreadRef, files: File[]) => {
    const landedBefore =
      router.buildLocation({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }).pathname === router.state.location.pathname;
    if (landedBefore) {
      queuePendingFileDrop({ threadRef, files });
      return;
    }
    const navigationId = `sidebar-file-drop-${(nextFileDropNavigationId += 1)}`;
    const settled = Promise.withResolvers<void>();
    let queuedId: string | null = null;
    const unsubscribeCommit = router.history.subscribe(({ location }) => {
      if (location.state.sidebarFileDropId !== navigationId) return;
      if (queuedId === null) queuedId = queuePendingFileDrop({ threadRef, files });
      settled.resolve();
    });
    const unsubscribeBlocked = onNavigationBlocked(router.history, (state) => {
      if (state.sidebarFileDropId === navigationId) settled.resolve();
    });
    navigateToThread(threadRef, { sidebarFileDropId: navigationId }).catch(() => {
      if (queuedId !== null) clearPendingFileDrop(queuedId);
      settled.resolve();
    });
    await settled.promise;
    unsubscribeCommit();
    unsubscribeBlocked();
  };

  const clearThreadSearch = () => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    setThreadSearchQuery("");
    setScrollActiveSearchResult(true);
    setSearchHighlightKey(null);
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (project) {
      setExpanded(
        [
          `environment:${thread.environmentId}`,
          sidebarFolderRowId(derivePhysicalProjectKey(project)),
        ],
        true,
      );
    }
    void navigateToThread(ref);
    if (match)
      openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, threadSearch.query));
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && threadSearchResults.length === 0)
      useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    if (event.key === "Escape" && isSearchingThreads) {
      event.preventDefault();
      event.stopPropagation();
      clearThreadSearch();
      return;
    }
    if (threadSearchResults.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = threadSearchResults.length;
      setScrollActiveSearchResult(true);
      setActiveSearchResultIndex(
        (activeSearchResultIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      const result = threadSearchResults[activeSearchResultIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      reportCommandFailure(result, gt`Failed to rename thread`);
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClickStable = useStableCallback(
    (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
      if (isSidebarNestedLinkClick(event.target)) return;
      const isModClick = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
      const threadKey = scopedThreadKey(threadRef);
      const openThreadKey =
        routeRowThreadKey !== null && orderedThreadKeysRef.current.includes(routeRowThreadKey)
          ? routeRowThreadKey
          : null;
      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey, openThreadKey);
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(threadKey, orderedThreadKeysRef.current, openThreadKey);
        return;
      }
      if (isTrailingDoubleClick(event.detail) && routeThreadKey === threadKey) return;
      void navigateToThread(threadRef);
    },
  );

  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
    wrap = true,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const sections = sectionByThreadKeyRef.current;
    const anchorKey = routeThreadKey === threadKey ? routeRowThreadKey : null;
    const currentIndex = orderedKeys.indexOf(anchorKey ?? threadKey);
    const nextCardRefs =
      currentIndex === -1
        ? []
        : [
            ...orderedKeys.slice(currentIndex + 1),
            ...(wrap ? orderedKeys.slice(0, currentIndex) : []),
          ].flatMap((key) => {
            const thread = threadByKeyRef.current.get(key);
            const section = sections.get(key);
            return thread &&
              section !== "settled" &&
              section !== "snoozed" &&
              !coParkingKeys?.has(key)
              ? [scopeThreadRef(thread.environmentId, thread.id)]
              : [];
          });
    return () => {
      const now = new Date().toISOString();
      const nextRef = nextCardRefs.find((ref) => {
        const thread = readThreadShell(ref);
        return (
          thread !== null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now })
        );
      });
      if (nextRef) void navigateToThread(nextRef);
      else if (shell) void handleNewThread(scopeProjectRef(shell.environmentId, shell.projectId));
      else void router.navigate({ to: "/" });
    };
  };

  const parkThread = async (
    action: "settle" | "snooze",
    threadRef: ScopedThreadRef,
    run: () => Promise<Parameters<typeof isAtomCommandInterrupted>[0]>,
    coParkingKeys?: ReadonlySet<string>,
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    const inflight = parkingKeysRef.current[action];
    if (inflight.has(threadKey)) return { status: "skipped" } as const;
    inflight.add(threadKey);
    const navigateAfterPark = planForwardNavigation(threadKey, coParkingKeys);
    const result = await run();
    inflight.delete(threadKey);
    if (result._tag === "Failure") {
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action,
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterPark?.();
    }
    return { status: "success" } as const;
  };

  const attemptSettleStable = useStableCallback(
    (threadRef: ScopedThreadRef, opts: { coSettlingKeys?: ReadonlySet<string> } = {}) => {
      void parkThread("settle", threadRef, () => settleThread(threadRef), opts.coSettlingKeys).then(
        (outcome) => {
          if (outcome.status === "failure")
            showErrorToast(gt`Failed to settle thread`, outcome.error);
        },
      );
    },
  );
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void parkThread(
        "snooze",
        threadRef,
        () => snoozeThread(threadRef, preset.snoozedUntil),
        opts.coSnoozingKeys,
      ).then((outcome) => {
        if (outcome.status === "failure")
          showErrorToast(gt`Failed to snooze thread`, outcome.error);
      });
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettleStable), [attemptSettleStable]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's snooze handler in the module-level snoozeAndAdvance registry
  useEffect(() => registerSnoozeAndAdvance(attemptSnooze), [attemptSnooze]);
  const planNextThreadStable = useStableCallback(
    (threadRef: ScopedThreadRef) =>
      planForwardNavigation(scopedThreadKey(threadRef), undefined, false) ?? (() => {}),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's list order in the module-level advanceToNextThread registry
  useEffect(() => registerAdvanceToNextThread(planNextThreadStable), [planNextThreadStable]);

  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (thread && thread.settledOverride !== "settled") {
        attemptSettleStable(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
      }
    }
  };
  const snoozeThreads = async (
    selectedThreads: readonly EnvironmentThreadShell[],
    preset: Pick<SnoozePreset, "snoozedUntil">,
  ) => {
    if (!checkThreadOperations(selectedThreads, true, messages)) return;
    const coSnoozingKeys = new Set(selectedThreads.map(threadShellKey));
    clearSelection();
    const outcomes = await Promise.all(
      selectedThreads.map((thread) =>
        parkThread(
          "snooze",
          scopeThreadRef(thread.environmentId, thread.id),
          () => snoozeThread(scopeThreadRef(thread.environmentId, thread.id), preset.snoozedUntil),
          coSnoozingKeys,
        ),
      ),
    );
    const anySnoozed = outcomes.some((outcome) => outcome.status === "success");
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "failure" ? [outcome.error] : [],
    );
    if (failures.length > 0) {
      showErrorToast(
        anySnoozed
          ? gt`${plural(
              { count: failures.length },
              {
                one: part`Failed to snooze ${{ count: failures.length }} thread`,
                other: part`Failed to snooze ${{ count: failures.length }} threads`,
              },
            )}`
          : gt`Failed to snooze threads`,
        failures[0],
      );
    }
  };

  const runThreadAction =
    (
      action: (
        threadRef: ScopedThreadRef,
      ) => Promise<Parameters<typeof isAtomCommandInterrupted>[0]>,
      errorTitle: string,
    ) =>
    (threadRef: ScopedThreadRef) => {
      void action(threadRef).then((result) => reportCommandFailure(result, errorTitle));
    };
  const attemptUnsettle = runThreadAction(unsettleThread, gt`Failed to un-settle thread`);
  const attemptUnsnooze = runThreadAction(unsnoozeThread, gt`Failed to wake thread`);
  const attemptPin = runThreadAction(pinThread, gt`Failed to pin thread`);
  const attemptUnpin = runThreadAction(confirmAndUnpinThread, gt`Failed to unpin thread`);

  const attachTreeRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const detachTree = attachSidebarTree(node);
    const shiftGuard = createSidebarShiftGuard(node);
    const orderChanges = new MutationObserver(() => shiftGuard.update());
    orderChanges.observe(node, { childList: true });
    return () => {
      orderChanges.disconnect();
      shiftGuard.dispose();
      dragSensorRef.current?.cancel();
      threadListRef.current = null;
      detachTree?.();
    };
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    return (selected.has(key) ? [...selected] : [key]).flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  const dndSensors = useSensors(
    useSensor(SidebarPointerSensor, {
      distance: SIDEBAR_DRAG_DISTANCE,
      onAttach: (sensor) => {
        dragSensorRef.current = sensor;
      },
      onFinish: () => {
        dragSensorRef.current = null;
        contextDragKeyRef.current = null;
        endThreadContextDrag();
      },
      onMove: (point) => {
        if (searchResultsListRef.current === null && !pointerOutsideThreadList(point)) {
          endThreadContextDrag();
          return false;
        }
        const dragThreads = contextDragThreads();
        const threadRef = parseScopedThreadKey(contextDragKeyRef.current ?? "");
        const title = (threadRef && readThreadShell(threadRef)?.title.trim()) || gt`Thread`;
        moveThreadContextDragGhost(point, { title, count: dragThreads.length });
        return true;
      },
      onDrop: (point) => {
        if (!pointerOutsideThreadList(point)) return false;
        dropThreadContext(point, contextDragThreads());
        return true;
      },
      commitReleasePosition: true,
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = orderedThreadKeys;
    threadByKeyRef.current = threadByKey;
    sectionByThreadKeyRef.current = sectionByThreadKey;
  });

  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
          onMove: (point) => {
            if (!pointerOutsideThreadList(point)) return false;
            targetKey = null;
            sweptKeys = [];
            setActionSweep(null);
            return true;
          },
          onDrop: pointerOutsideThreadList,
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") return settleThreads(keys);
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (!ref) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((k) => threadByKeyRef.current.has(k));
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectedThreads = threadKeys.flatMap((k) => {
        const t = threadByKeyRef.current.get(k);
        return t ? [t] : [];
      });
      const nowIso = new Date().toISOString();
      const settlingThreads = selectedThreads.filter((t) => t.settledOverride !== "settled");
      const canSnoozeSelection = selectedThreads.every(
        (t) => serverConfigs.has(t.environmentId) && canSnooze(t, { now: nowIso }),
      );
      const titleRegenerationThreads = selectedThreads.filter((t) =>
        serverConfigs.has(t.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (t) => t.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem(
        {
          supportedCount: titleRegenerationThreads.length,
          actionableCount: regeneratableTitleThreads.length,
        },
        messages,
      );
      const pinnedSelectedThreads = selectedThreads.filter(
        (t) => serverConfigs.has(t.environmentId) && t.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem(
        { pinnedCount: pinnedSelectedThreads.length },
        messages,
      );
      const markUnreadThreads = selectedThreads.filter(
        (t) => canMarkLatestRunUnread(t.latestRun) && threadRuntimeCanArchive(t.runtime),
      );
      const snoozePresets = resolveSnoozePresets(
        new Date(),
        timestampFormat,
        selectedThreads[0]!.environmentId,
        messages,
      );
      const groups = joinableGroups(selectedThreads);
      const canOperateAll = canOperateThreads(selectedThreads);
      const canTriageAll = canOperateThreads(selectedThreads, true);
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          joinMenuGroups([
            [
              ...(unpinMenuItem
                ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
                : []),
              ...(canSnoozeSelection
                ? [
                    {
                      id: "snooze",
                      label: gt`Snooze (${{ count }})`,
                      disabled: !canTriageAll,
                      children: [
                        ...snoozePresets.map((preset) => ({
                          id: `snooze:${preset.id}`,
                          label: preset.label,
                          detail: preset.whenLabel,
                          disabled: !canTriageAll,
                        })),
                        {
                          id: "snooze:custom",
                          label: gt`Custom…`,
                          separatorBefore: snoozePresets.length > 0,
                          disabled: !canTriageAll,
                        },
                      ],
                    },
                  ]
                : []),
              {
                id: "settle",
                label: gt`Settle (${{ count: settlingThreads.length }})`,
                disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads, true),
              },
              ...(markUnreadThreads.length > 0
                ? [
                    {
                      id: "mark-unread",
                      label: gt`Mark unread (${{ count: markUnreadThreads.length }})`,
                    },
                  ]
                : []),
            ],
            [
              ...(titleRegenerationMenuItem
                ? [
                    {
                      ...titleRegenerationMenuItem,
                      disabled:
                        titleRegenerationMenuItem.disabled ||
                        !canOperateThreads(regeneratableTitleThreads),
                    },
                  ]
                : []),
              ...(groups
                ? buildGroupMenuItems(
                    {
                      grouped: selectedThreads.some((t) => t.group),
                      groups,
                      disabled: !canOperateAll,
                    },
                    messages,
                  )
                : []),
            ],
            [
              {
                id: "delete",
                label: gt`Delete (${{ count }})`,
                destructive: true,
                disabled: !canOperateAll,
              },
            ],
          ]),
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const action = clicked.value;
      const actionTargets =
        action === "unpin"
          ? pinnedSelectedThreads
          : action === "regenerate-title"
            ? regeneratableTitleThreads
            : action === "settle"
              ? settlingThreads.flatMap((t) => {
                  const cur = threadByKeyRef.current.get(threadShellKey(t));
                  return cur && cur.settledOverride !== "settled" ? [cur] : [];
                })
              : selectedThreads;
      if (action === "settle" && actionTargets.length === 0) return;
      if (
        action !== "mark-unread" &&
        !checkThreadOperations(actionTargets, isThreadTriageAction(action), messages)
      )
        return;
      const joined = joinableGroups(selectedThreads)?.find((g) => action === `group:${g.id}`);
      if (joined || action === "group" || action === "ungroup") {
        clearSelection();
        if (joined)
          void setThreadGroups(selectedThreads.map((thread) => ({ thread, group: joined })));
        else if (action === "group")
          openThreadGroupDialog({ kind: "add", threads: selectedThreads });
        else void setThreadGroups(ungrouped(selectedThreads));
        return;
      }
      if (action.startsWith("snooze:")) {
        const preset = await resolveSnoozeChoice(
          action,
          snoozePresets,
          selectedThreads[0]!.environmentId,
        );
        if (preset) await snoozeThreads(selectedThreads, preset);
        return;
      }
      if (action === "unpin") {
        for (const t of pinnedSelectedThreads) attemptUnpin(scopeThreadRef(t.environmentId, t.id));
        clearSelection();
        return;
      }
      if (action === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((t) =>
              regenerateThreadTitle({ environmentId: t.environmentId, input: { threadId: t.id } }),
            ),
          ),
          messages,
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (action === "settle") {
        settleThreads(actionTargets.map(threadShellKey));
        clearSelection();
        return;
      }
      if (action === "mark-unread") {
        for (const t of markUnreadThreads) markThreadUnread(scopeThreadRef(t.environmentId, t.id));
        clearSelection();
        return;
      }
      if (action !== "delete") return;
      if (
        confirmThreadDelete &&
        !(await confirmDialog(
          api,
          [
            gt`${plural(
              { count },
              {
                one: part`Delete ${{ count }} thread?`,
                other: part`Delete ${{ count }} threads?`,
              },
            )}`,
            gt`This permanently clears conversation history for these threads.`,
          ].join("\n"),
          { variant: "destructive" },
        ))
      )
        return;
      if (
        !checkThreadOperations(
          threadKeys.flatMap((k) => {
            const t = threadByKeyRef.current.get(k);
            return t ? [t] : [];
          }),
          undefined,
          messages,
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deleted) => {
          const t = threadByKeyRef.current.get(threadKey);
          return t
            ? deleteThread(scopeThreadRef(t.environmentId, t.id), { deletedThreadKeys: deleted })
            : null;
        },
      });
      if (firstFailure !== null)
        showErrorToast(gt`Failed to delete threads`, squashAtomCommandFailure(firstFailure));
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (k) => {
          const ref = parseScopedThreadKey(k);
          return ref !== null && readThreadShell(ref) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = findProjectGroup(
          projectGroupsRef.current,
          session.environmentId,
          session.projectId,
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems(
              {
                hasPath: Boolean(workspacePath),
                hasBranch: Boolean(session.branch),
                hasProject: projectGroup != null,
              },
              messages,
            ),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        if (clicked.value === "project-settings" && projectGroup) {
          openProjectSettings(projectGroup, {
            environmentId: session.environmentId,
            projectId: session.projectId,
          });
        } else if (clicked.value === "copy-path" && workspacePath) {
          copyText(workspacePath, gt`Failed to copy path`);
        } else if (clicked.value === "copy-branch" && session.branch) {
          copyText(session.branch, gt`Failed to copy branch`, BRANCH_CLIPBOARD_TARGET);
        } else if (clicked.value === "discard") {
          const current = useComposerDraftStore.getState().getDraftSession(draftId);
          if (current && !current.promotedTo) discardComposerDraft(draftId);
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        const thread = threadByKeyRef.current.get(threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const threadSection = sectionByThreadKeyRef.current.get(threadKey);
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
          messages,
        );
        const wasPoppedOut = isThreadPoppedOut(threadRef);
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildSidebarThreadMenuItems(
              {
                canOperate: readEnvironmentScope(
                  threadRef.environmentId,
                  AuthOrchestrationOperateScope,
                ),
                canTriage: threadTriagePermitted(threadRef.environmentId),
                ...(readEnvironmentThreadGroupsEnabled(thread.environmentId)
                  ? { grouped: !!thread.group }
                  : {}),
                branch: thread.branch ?? null,
                isPinned: thread.pinnedAt != null,
                isSettled: threadSection === "settled",
                isSnoozed: threadSection === "snoozed",
                canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
                isRegeneratingTitle,
                isRunning: !threadRuntimeCanArchive(thread.runtime),
                hasCompletedRun: canMarkLatestRunUnread(thread.latestRun),
                canShareWithGuest: appAtomRegistry.get(
                  canShareWithGuestAtom(threadRef.environmentId),
                ),
                canMoveWorkspace: canMoveThreadWorkspace(thread),
                canContinueElsewhere:
                  threadCanStartHandoff(thread.handoff) &&
                  readCanMoveThreads(threadRef.environmentId),
                canTurnIntoProject: canTurnThreadIntoProject(threadRef),
                canRename: !fromSearch,
                canPopout: threadPopoutsSupported && (threadPopoutWindowsEnabled || wasPoppedOut),
                isPoppedOut: wasPoppedOut,
                ...(threadKey === routeThreadKey
                  ? { shortcutLabel: (command) => shortcutLabelForCommand(keybindings, command) }
                  : {}),
                supports: {
                  settlement: configLoaded,
                  snooze: configLoaded,
                  pinning: configLoaded,
                  titleRegeneration: configLoaded,
                },
                snoozePresets,
                confirmsDelete: confirmThreadDelete,
              },
              messages,
            ),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        const action = clicked.value;
        if (
          threadActionRequiresOperate(action) &&
          !checkThreadOperations([thread], isThreadTriageAction(action), messages)
        )
          return;
        if (action.startsWith("snooze:")) {
          const preset = await resolveSnoozeChoice(action, snoozePresets, thread.environmentId);
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (action) {
          case "group":
            return openThreadGroupDialog({ kind: "add", threads: [thread] });
          case "ungroup":
            void setThreadGroups(ungrouped([thread]));
            return;
          case "popout":
            return wasPoppedOut ? closeThreadPopout(threadRef) : popOutThread(threadRef, messages);
          case "settle":
            return attemptSettleStable(threadRef);
          case "unsettle":
            return attemptUnsettle(threadRef);
          case "unsnooze":
            return attemptUnsnooze(threadRef);
          case "pin":
            return attemptPin(threadRef);
          case "unpin":
            return attemptUnpin(threadRef);
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt`Project created`,
                description: thread.title,
              });
            } else {
              reportCommandFailure(result, gt`Could not turn thread into a project`);
            }
            return;
          }
          case "rename":
            return startThreadRename(threadRef, thread.title);
          case "share-guest":
            return openGuestShareDialog(threadRef);
          case "move-workspace":
            return openThreadWorkspaceDialog(threadRef, "project");
          case "continue-elsewhere":
            return openThreadHandoffDialog(threadRef);
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast(
              [
                await regenerateThreadTitle({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId },
                }),
              ],
              messages,
            );
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            return markThreadUnread(threadRef);
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Path unavailable`,
                  description: gt`This thread does not have a workspace path to copy.`,
                }),
              );
              return;
            }
            return copyText(threadWorkspacePath, gt`Failed to copy path`);
          case "copy-branch":
            if (thread.branch)
              copyText(thread.branch, gt`Failed to copy branch`, BRANCH_CLIPBOARD_TARGET);
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), messages),
            );
            return;
          case "copy-thread-id":
            return copyText(thread.id, gt`Failed to copy thread ID`);
          case "archive": {
            if (
              confirmThreadArchive &&
              !(await confirmDialog(api, gt`Archive thread "${{ title: thread.title }}"?`))
            )
              return;
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              onArchived: () => {
                didArchive = true;
              },
            });
            reportCommandFailure(
              result,
              didArchive
                ? gt`Thread archived, but navigation failed`
                : gt`Failed to archive thread`,
            );
            return;
          }
          case "delete": {
            if (
              confirmThreadDelete &&
              !(await confirmDialog(
                api,
                [
                  gt`Delete thread "${{ title: thread.title }}"?`,
                  gt`This permanently clears conversation history for this thread.`,
                ].join("\n"),
                { variant: "destructive" },
              ))
            )
              return;
            reportCommandFailure(await deleteThread(threadRef), gt`Failed to delete thread`);
            return;
          }
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent, capture: boolean) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        isCommandPaletteOpen() ||
        isModelPickerOpen() ||
        isInsideKeybindingCapture(event.target)
      )
        return;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        matchCommand: (candidate) =>
          capture
            ? threadTraversalDirectionFromCommand(candidate) !== null
            : threadJumpIndexFromCommand(candidate) !== null,
        readContext: () => threadShortcutContext(routeThreadRef),
      });
      const traversalDirection = capture ? threadTraversalDirectionFromCommand(command) : null;
      const jumpIndex = capture ? null : threadJumpIndexFromCommand(command ?? "");
      if ((traversalDirection === null && jumpIndex === null) || blockConfirmationShortcut(event))
        return;
      const targetRowKey =
        traversalDirection !== null
          ? resolveAdjacentThreadId({
              threadIds: orderedRowKeys,
              currentThreadId: routeRowKey,
              direction: traversalDirection,
            })
          : (orderedRowKeys[jumpIndex!] ?? null);
      if (!targetRowKey) return;
      const targetDraftId = draftIdByRowKey.get(targetRowKey);
      const targetThread = threadByKey.get(targetRowKey);
      if (targetDraftId === undefined && !targetThread) return;
      event.preventDefault();
      event.stopPropagation();
      if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
      else if (targetThread)
        void navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
    };
    const onCapture = (event: KeyboardEvent) => onWindowKeyDown(event, true);
    const onBubble = (event: KeyboardEvent) => onWindowKeyDown(event, false);
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onBubble);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onBubble);
    };
  }, [
    draftIdByRowKey,
    keybindings,
    navigateToDraft,
    navigateToThread,
    orderedRowKeys,
    routeRowKey,
    routeThreadRef,
    threadByKey,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        draftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    closeMobile();
    const scopedProjectRef = resolveScopedNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      scopedProjectGroups,
      viewed: newThreadContext.activeThread ?? newThreadContext.activeDraftThread,
    });
    if (scopedProjectRef) {
      void handleNewThread(scopedProjectRef);
      return;
    }
    if (
      shouldCreateNewThreadInCurrentProject(
        event?.shiftKey ?? false,
        scopeGroups.length,
        projectGroups.length,
      )
    ) {
      void startNewThreadFromContext({
        activeDraftThread: newThreadContext.activeDraftThread,
        activeThread: newThreadContext.activeThread ?? undefined,
        defaultProjectRef: newThreadContext.defaultProjectRef,
        handleNewThread,
      }).then((started) => {
        if (!started) openCommandPalette({ open: "new-thread-in" });
      });
      return;
    }
    openCommandPalette({ open: "new-thread-in" });
  };

  const canNewThreadInCurrent = shouldCreateNewThreadInCurrentProject(
    false,
    scopeGroups.length,
    projectGroups.length,
  );
  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (canNewThreadInCurrent ? shortcutLabelForCommand(keybindings, "chat.newLocal") : undefined);

  const renderThreadRow = (
    thread: EnvironmentThreadShell,
    section: SidebarSection,
    folderRow: string,
  ) => {
    const threadKey = threadShellKey(thread);
    const projectKey = `${thread.environmentId}:${thread.projectId}` as const;
    const configLoaded = serverConfigs.has(thread.environmentId);
    const isRenaming = renamingThreadKey === threadKey;
    return (
      <DraggableThreadRow
        key={threadKey}
        dragId={threadKey}
        dragDisabled={isRenaming}
        thread={thread}
        variant={folderRowsMultiline ? "folder-multiline" : "folder"}
        layout={rowLayout}
        navigationParent={folderRow}
        variantAction={
          section === "snoozed" ? "unsnooze" : section === "settled" ? "unsettle" : "settle"
        }
        settlementSupported={configLoaded}
        snoozeSupported={configLoaded}
        pinningSupported={configLoaded}
        multiplePullRequestsSupported={configLoaded}
        isPinned={thread.pinnedAt != null}
        sweepAction={actionSweep?.keys.has(threadKey) ? actionSweep.action : null}
        snoozeWakeLabelText={
          section === "snoozed" && thread.snoozedUntil != null
            ? snoozeWakeLabel(thread.snoozedUntil, { now: new Date().toISOString() }, messages)
            : null
        }
        wokeAt={threadWokeAt(thread, { now: snoozeNow })}
        isActive={routeRowThreadKey === threadKey}
        revealRef={routeRowThreadKey === threadKey ? revealActiveRow : undefined}
        isRouteThread={routeThreadKey === threadKey}
        readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
        jumpLabel={showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null}
        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
        environmentMachine={environmentMachineById.get(thread.environmentId) ?? "server"}
        project={projectByKey.get(projectKey) ?? null}
        projectIconFallbacks={projectIconFallbacksByKey.get(projectKey)}
        projectDisplayName={projectDisplayNameByKey.get(projectKey) ?? null}
        providerEntryByInstanceId={
          providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
        }
        timestampFormat={timestampFormat}
        onThreadClick={handleThreadClickStable}
        onThreadActivate={navigateToThread}
        onStartRename={startThreadRename}
        onRenameTitleChange={setRenamingTitle}
        onCommitRename={commitThreadRename}
        onCancelRename={cancelThreadRename}
        isRenaming={isRenaming}
        renamingTitle={isRenaming ? renamingTitle : ""}
        onContextMenu={handleThreadContextMenu}
        onSettle={attemptSettleStable}
        onActionSweepStart={startActionSweep}
        onUnsettle={attemptUnsettle}
        onSnooze={attemptSnooze}
        onUnsnooze={attemptUnsnooze}
        onUnpin={attemptUnpin}
        onAcknowledgeWoke={acknowledgeWoke}
        onFileDropThreads={handleThreadFileDrop}
      />
    );
  };

  return (
    <SidebarFolderDrop>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        ref={sidebarContentRef}
        className="min-h-full"
        fixedHeader={
          <SidebarGroup className="z-[1]">
            <SidebarThreadHeader
              hasProjects={projectGroups.length > 0}
              projectScope={
                <SidebarProjectScopeMenu
                  scopeGroups={scopeGroups}
                  scopedProjectGroups={scopedProjectGroups}
                  projectScopeKeys={projectScopeKeys}
                  showProjectEnvironments={showProjectEnvironments}
                  primaryEnvironmentId={primaryEnvironmentId}
                  environmentMachineById={environmentMachineById}
                  keybindings={keybindings}
                  onSetProjectScopeKeys={setProjectScopeKeys}
                  onToggleProjectScopeKey={toggleProjectScopeKey}
                  onOpenProjectSettings={openProjectSettings}
                  onOpenAddProject={openAddProjectCommandPalette}
                />
              }
              onNewThread={handleNewThreadClick}
              newThreadDisabled={projects.length === 0}
              newThreadShortcutLabel={newThreadShortcutLabel}
              newThreadInProjectShortcutLabel={shortcutLabelForCommand(
                keybindings,
                "chat.newLocal",
              )}
              showNewThreadInProjectHint={!canNewThreadInCurrent}
              searchInputRef={threadSearchInputRef}
              searchQuery={threadSearchQuery}
              onSearchQueryChange={(value) => {
                setThreadSearchQuery(value);
                setScrollActiveSearchResult(true);
                setSearchHighlightKey(null);
              }}
              onSearchKeyDown={handleThreadSearchKeyDown}
              isSearching={isSearchingThreads}
              searchResultCount={threadSearchResults.length}
              activeSearchResultIndex={activeSearchResultIndex}
              onClearSearch={clearThreadSearch}
            />
          </SidebarGroup>
        }
      >
        <SidebarGroup className="flex-1" role="presentation">
          {isSearchingThreads ? (
            threadSearchResults.length > 0 ? (
              <DndContext
                sensors={dndSensors}
                autoScroll={false}
                onDragStart={(event) => {
                  contextDragKeyRef.current = String(event.active.id);
                }}
              >
                <ul
                  ref={searchResultsListRef}
                  id="sidebar-thread-search-results"
                  role="listbox"
                  aria-label={gt`Thread search results`}
                  className="flex flex-col gap-px"
                >
                  {threadSearchResults.map((thread, index) => {
                    const threadKey = threadShellKey(thread);
                    const projectKey = `${thread.environmentId}:${thread.projectId}` as const;
                    const isHighlighted = activeSearchResultIndex === index;
                    return (
                      <SidebarSearchResultRow
                        isSettled={sectionByThreadKey.get(threadKey) === "settled"}
                        key={threadKey}
                        thread={thread}
                        project={projectByKey.get(projectKey) ?? null}
                        projectIconFallbacks={projectIconFallbacksByKey.get(projectKey)}
                        projectDisplayName={projectDisplayNameByKey.get(projectKey) ?? null}
                        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                        environmentMachine={
                          environmentMachineById.get(thread.environmentId) ?? "server"
                        }
                        providerEntryByInstanceId={
                          providerEntriesByEnvironment.get(thread.environmentId) ??
                          EMPTY_PROVIDER_ENTRIES
                        }
                        isHighlighted={isHighlighted}
                        scrollIntoView={isHighlighted && scrollActiveSearchResult}
                        isRouteActive={routeRowThreadKey === threadKey}
                        resultId={threadSearchResultId(index)}
                        searchMatch={
                          threadSearchMatchByKey.get(
                            threadSearchMatchKey({
                              environmentId: thread.environmentId,
                              threadId: thread.id,
                            }),
                          ) ?? null
                        }
                        searchQuery={threadSearchQuery}
                        searchMatchQuery={threadSearch.query}
                        onHighlight={() => {
                          setScrollActiveSearchResult(false);
                          setActiveSearchResultIndex(index);
                        }}
                        onSelect={() => selectThreadSearchResult(thread)}
                        onContextMenu={handleSearchResultContextMenu}
                        onFileDropThreads={handleThreadFileDrop}
                      />
                    );
                  })}
                </ul>
              </DndContext>
            ) : (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                {threadSearch.isPending
                  ? gt`Searching thread messages…`
                  : threadSearch.failed
                    ? gt`Couldn't search thread messages`
                    : gt`No threads found`}
              </p>
            )
          ) : (
            <>
              {projects.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-6 text-xs text-sidebar-muted-foreground">
                  <T>No projects yet</T>
                  <button
                    type="button"
                    onClick={openAddProjectCommandPalette}
                    className="flex items-center gap-1 rounded-md px-2 py-1 hover:bg-sidebar-row-hover"
                  >
                    <PlusIcon className="size-3" />
                    <T>Add project</T>
                  </button>
                </div>
              ) : null}
              <DndContext
                sensors={dndSensors}
                autoScroll={false}
                onDragStart={(event) => {
                  contextDragKeyRef.current = String(event.active.id);
                }}
              >
                <ul
                  ref={attachTreeRef}
                  role="presentation"
                  className={cn(
                    "relative flex flex-col gap-px [&_[data-testid=sidebar-row-folder]]:ps-16",
                    actionSweep !== null && "**:pointer-events-none",
                  )}
                >
                  {visibleTree.flatMap((environment) => {
                    const items: ReactNode[] = [
                      <li key={environment.key} className="mt-2 list-none first:mt-0">
                        <button
                          type="button"
                          data-sidebar-row={environment.key}
                          aria-expanded={environment.open}
                          onClick={() => setExpanded(environment.key, !environment.open)}
                          className="flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-left text-sm font-semibold text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <ChevronDownIcon
                            aria-hidden
                            className={cn("size-3 shrink-0", !environment.open && "-rotate-90")}
                          />
                          {environment.id === localEnvironmentId ? (
                            <MonitorIcon aria-hidden className="size-4 shrink-0" />
                          ) : (
                            <ServerIcon aria-hidden className="size-4 shrink-0" />
                          )}
                          <span className="truncate">{environment.label}</span>
                        </button>
                      </li>,
                    ];
                    for (const folder of environment.folders) {
                      const folderThreads = folder.entries.flatMap((entry) =>
                        typeof entry.value === "string" ? [] : [entry.value],
                      );
                      items.push(
                        <SidebarProjectFolderHeader
                          key={folder.rowId}
                          project={folder.project}
                          parent={environment.key}
                          rowId={folder.rowId}
                          collapsed={!folder.open}
                          hiddenThreads={folder.open ? [] : folderThreads}
                          onToggle={() => setExpanded(folder.rowId, !folder.open)}
                          onNewThread={startThreadInProjectFolder}
                          onContextMenu={handleProjectFolderContextMenu}
                        />,
                      );
                      for (const { key, value } of folder.rows) {
                        items.push(
                          typeof value !== "string" ? (
                            renderThreadRow(value, sectionByThreadKey.get(key)!, folder.rowId)
                          ) : (
                            <SidebarDraftBlock
                              key={key}
                              parent={folder.rowId}
                              draftIds={[value]}
                              routeDraftComposer={routeDraftComposer}
                              terminalLabels={draftTerminalLabels}
                              jumpLabelByDraftId={draftJumpLabelById}
                              projectDisplayNameByKey={projectDisplayNameByKey}
                              routeDraftId={routeDraftIdForRows}
                              onNavigateToDraft={navigateToDraft}
                              onDraftContextMenu={handleDraftContextMenu}
                            />
                          ),
                        );
                      }
                      if (folder.open) {
                        items.push(
                          <SidebarProjectHistory
                            key={folder.rowId + ":history"}
                            parent={folder.rowId}
                            environmentId={environment.id}
                            projectIds={folder.projectIds}
                            threads={folderThreads}
                            hidden={folder.entries.length - folder.rows.length}
                            pages={limits[folder.rowId]?.pages ?? 0}
                            onShowMore={(pages) =>
                              setLimits((current) => ({
                                ...current,
                                [folder.rowId]: {
                                  rows:
                                    (current[folder.rowId]?.rows ?? SIDEBAR_PROJECT_PAGE_SIZE) +
                                    SIDEBAR_PROJECT_PAGE_SIZE,
                                  pages,
                                },
                              }))
                            }
                          />,
                        );
                      }
                    }
                    return items;
                  })}
                </ul>
              </DndContext>
            </>
          )}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
    </SidebarFolderDrop>
  );
}
