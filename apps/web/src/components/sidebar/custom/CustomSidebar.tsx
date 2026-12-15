/**
 * Custom 3-level sidebar tree (Environment -> Project folder -> Thread/Draft) enabled via
 * `Sidebar`'s `customTree` prop (`AppSidebarLayout.tsx` -> `Sidebar.tsx`). Built on
 * `buildSidebarHierarchy` and kept React Compiler compatible (no manual memoization hacks).
 */
import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { buildSidebarHierarchy } from "@t3tools/client-runtime/state/sidebar-hierarchy";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type {
  ContextMenuSource,
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
} from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  MonitorIcon,
  PlusIcon,
  ServerIcon,
  SquarePenIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  memo,
  useLayoutEffect,
  useState,
  type KeyboardEvent as RKE,
  type MouseEvent as RME,
  type ReactNode,
} from "react";
import {
  DraftId,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type DraftSessionState,
} from "~/composerDraftStore";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { discardComposerDraft } from "~/lib/discardComposerDraft";
import { terminalContextDisplayLabels } from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { useEnvironmentIdentities } from "~/state/environments";
import { useOlderSettledShelf } from "~/state/olderSettledShelf";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { markdownProseDirection, textDirection } from "~/textDirection";
import type { Project, SidebarThreadSummary } from "~/types";
import { useUiStateStore } from "~/uiStateStore";
import { ProjectFavicon } from "../../ProjectFavicon";
import {
  resolveSidebarFolderDot,
  resolveSidebarRowAccessibility,
  resolveThreadLastVisitedAt,
  type SidebarSection,
} from "../../Sidebar.logic";
import { Button } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { useSidebarMobile } from "../../ui/sidebar";
import { draftTerminalLabel, useDraftTerminalLabels } from "../SidebarDraftBlock";
import { sidebarFolderRowId } from "../SidebarProjectFolderHeader";
import {
  draftPenClassName,
  draftSurfaceClassName,
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
} from "../SidebarThreadRow";

type Pos = { x: number; y: number };
const PAGE_SIZE = 25;
const DOT_CLS = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;
const DOT_LBL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;
const tKey = (t: Pick<SidebarThreadSummary, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(t.environmentId, t.id));
const pKey = (envId: EnvironmentId, pid: ProjectId) => `${envId}:${pid}` as const;

const ProjectFolderHeader = memo(function ProjectFolderHeader(p: {
  project: Project;
  parent: string;
  rowId: string;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: () => void;
  onNewThread: (project: Project) => void;
  onContextMenu: (project: Project, pos: Pos, src: ContextMenuSource) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const visited = useUiStateStore((s) => s.threadLastVisitedAtById);
  const { project, rowId, collapsed, hiddenThreads } = p;
  const dot = hiddenThreads.length
    ? resolveSidebarFolderDot(
        hiddenThreads.map((t) => ({
          ...t,
          lastVisitedAt: resolveThreadLastVisitedAt(t.lastVisitedAt, visited[tKey(t)]),
        })),
      )
    : null;
  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative ms-3 list-none"
    >
      <SharedTooltipTrigger
        label={project.workspaceRoot}
        render={
          <button
            type="button"
            data-sidebar-row={rowId}
            data-sidebar-parent={p.parent}
            aria-expanded={!collapsed}
            onClick={p.onToggle}
            onContextMenu={(e) => {
              e.preventDefault();
              p.onContextMenu(project, { x: e.clientX, y: e.clientY }, contextMenuSourceOf(e));
            }}
            className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
        <ProjectFavicon project={project} className="size-4 shrink-0" />
        <span
          className="min-w-0 flex-1 truncate pe-5 text-sm font-medium text-sidebar-foreground/90"
          dir={textDirection(project.title)}
        >
          {project.title}
        </span>
        {dot && (
          <span className={cn("size-1.5 shrink-0 rounded-full", DOT_CLS[dot])}>
            <span className="sr-only">{m(DOT_LBL[dot])}</span>
          </span>
        )}
        {collapsed && hiddenThreads.length > 0 && (
          <span className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
            {hiddenThreads.length}
          </span>
        )}
      </SharedTooltipTrigger>
      <span className="absolute inset-y-0 right-2 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`New thread in ${{ project: project.title }}`}
              onClick={() => p.onNewThread(project)}
            />
          }
          label={
            <T>
              New thread in <Var>{project.title}</Var>
            </T>
          }
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});

const SidebarDraftRow = memo(function SidebarDraftRow(p: {
  parent: string;
  draftId: DraftId;
  routeDraftComposer: ComposerThreadDraftState | null;
  terminalLabels: ReadonlyMap<string, string>;
  projectDisplayName: string | null;
  isActive: boolean;
  jumpLabel: string | null;
  onNavigate: (id: DraftId) => void;
  onContextMenu: (id: DraftId, pos: Pos, src: ContextMenuSource) => void;
}) {
  const { draftId, isActive } = p;
  const session = useComposerDraftStore((s) => s.draftThreadsByThreadKey[draftId]);
  const stored = useComposerDraftStore((s) =>
    isActive && p.routeDraftComposer ? null : (s.draftsByThreadKey[draftId] ?? null),
  );
  const gt = useGT();
  const resolve = useMessages();
  if (!session) return null;
  const c = (isActive ? p.routeDraftComposer : null) ?? stored;
  const tLabels = terminalContextDisplayLabels(c?.terminalContexts ?? [], resolve);
  const promptPreview =
    assistantCitationsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(
          c?.prompt ?? "",
          (o) => (o.kind === "terminal" ? tLabels.get(o.contextId) : undefined) ?? o.label,
        ),
      ),
    )
      .trim()
      .split("\n", 1)[0] ?? "";
  const count =
    Math.max(c?.images.length ?? 0, c?.persistedAttachments.length ?? 0) +
    (c?.files.length ?? 0) +
    (c?.terminalContexts.length ?? 0) +
    (c?.previewAnnotations.length ?? 0) +
    (c?.reviewComments.length ?? 0);
  const termLabel = draftTerminalLabel(session, p.terminalLabels);
  const preview =
    promptPreview ||
    (count === 0 && termLabel !== null
      ? termLabel
      : gt`${plural({ count }, { one: part`${{ count }} attachment`, other: part`${{ count }} attachments` })}`);
  const a11y = resolveSidebarRowAccessibility({
    title: preview,
    statusLabel: gt`Unsent draft`,
    projectDisplayName: p.projectDisplayName,
    isActive,
  });
  return (
    <li className="ms-8 list-none py-0.5">
      <div
        role="button"
        tabIndex={0}
        data-sidebar-parent={p.parent}
        data-sidebar-row={`draft:${draftId}`}
        aria-label={a11y.label}
        aria-current={a11y.current}
        data-testid="sidebar-draft-row"
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isActive
            ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : draftSurfaceClassName,
        )}
        onClick={() => p.onNavigate(draftId)}
        onContextMenu={(e: RME) => {
          e.preventDefault();
          p.onContextMenu(draftId, { x: e.clientX, y: e.clientY }, contextMenuSourceOf(e));
        }}
        onKeyDown={(e: RKE) => {
          if ((e.target as HTMLElement).closest("button")) return;
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            p.onContextMenu(draftId, { x: r.left, y: r.bottom }, "keyboard");
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            p.onNavigate(draftId);
          }
        }}
      >
        <div className="flex h-9 min-w-0 items-center gap-2 ps-4 pe-2">
          <SquarePenIcon aria-hidden className={draftPenClassName} />
          <span
            className="min-w-0 flex-1 truncate text-start text-sm text-sidebar-foreground"
            dir={markdownProseDirection(preview)}
          >
            {preview}
          </span>
          <span
            className={cn(
              "ml-auto flex h-5 min-w-5 shrink-0 items-center justify-end",
              p.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
            )}
          >
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt`Discard draft`}
                  onClick={(e: RME) => {
                    e.preventDefault();
                    e.stopPropagation();
                    discardComposerDraft(draftId);
                  }}
                  className="pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              }
              label={<T>Discard draft</T>}
            />
            {p.jumpLabel && <JumpHintBadge label={p.jumpLabel} />}
          </span>
        </div>
      </div>
    </li>
  );
});

// Combines locally paginated rows (`hidden`) with server-unloaded settled history (`unloaded`),
// only growing the remote shelf page when local hidden rows fall below `PAGE_SIZE`.
function ProjectHistoryRow(p: {
  environmentId: EnvironmentId;
  projectIds: readonly ProjectId[];
  parent: string;
  threads: readonly EnvironmentThreadShell[];
  hidden: number;
  pages: number;
  onShowMore: (pages: number) => void;
}) {
  const gt = useGT();
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId: p.environmentId, projectIds: p.projectIds }],
    expanded: true,
    visibleCount: 0,
    initialPages: new Map([[p.environmentId, p.pages]]),
  });
  const history = shelf.environments.get(p.environmentId);
  const exhausted =
    (shelf.pages.get(p.environmentId) ?? 0) > 0 &&
    history?.pages.status === "ready" &&
    history.pages.frontier === null;
  const unloaded = exhausted ? 0 : shelf.unloadedCount(p.threads);
  const remaining = p.hidden + unloaded;
  if (!remaining && !shelf.loading && !shelf.failed) return null;
  const count = Math.min(remaining, PAGE_SIZE);
  return (
    <li className="list-none">
      <button
        type="button"
        data-sidebar-row={`${p.parent}:more`}
        data-sidebar-parent={p.parent}
        aria-disabled={shelf.loading}
        className="flex h-8 w-full items-center gap-2 rounded-md ps-10 text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover"
        onClick={() => {
          if (shelf.loading) return;
          if (shelf.failed) return shelf.retry();
          const cur = shelf.pages.get(p.environmentId) ?? 0;
          const load = unloaded > 0 && p.hidden < PAGE_SIZE;
          if (load) shelf.grow(new Map([[p.environmentId, cur + 1]]));
          p.onShowMore(load ? cur + 1 : cur);
        }}
      >
        <ChevronDownIcon aria-hidden className="size-3" />
        {shelf.loading
          ? gt`Loading`
          : shelf.failed
            ? gt`Could not load older threads. Retry`
            : gt`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`}
      </button>
    </li>
  );
}

// Always runs hooks unconditionally before the `!enabled` early return so `Sidebar.tsx` can toggle
// `customTree` safely; normalizes `"working"` sections to `"active"` and forces the routed row
// visible even when its folder is paginated past `PAGE_SIZE`.
export function useCustomSidebarTree(
  enabled: boolean,
  input: {
    scopedProjectKeys: ReadonlySet<string> | null;
    searchableThreads: readonly EnvironmentThreadShell[];
    draftIds: readonly DraftId[];
    routeDraftId: DraftId | null;
    routeRowThreadKey: string | null;
    routeDraftThread: DraftSessionState | null;
    searchKeys: readonly string[] | null;
    baseSections: ReadonlyMap<string, SidebarSection>;
  },
) {
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const expanded = useUiStateStore((s) => s.projectExpandedById);
  const setExpanded = useUiStateStore((s) => s.setProjectExpanded);
  const draftSessions = useComposerDraftStore((s) => s.draftThreadsByThreadKey);
  const [limits, setLimits] = useState<Record<string, { rows: number; pages: number }>>({});

  const projectByKey = enabled
    ? new Map(projects.map((p) => [pKey(p.environmentId, p.id), p] as const))
    : null;
  const threadByKey = enabled
    ? new Map(input.searchableThreads.map((t) => [tKey(t), t] as const))
    : null;
  const routeRowKey =
    input.routeDraftId !== null && input.draftIds.includes(input.routeDraftId)
      ? `draft:${input.routeDraftId}`
      : input.routeRowThreadKey;
  const routeItem = enabled
    ? input.routeRowThreadKey
      ? threadByKey!.get(input.routeRowThreadKey)
      : input.routeDraftThread
    : null;
  const routeFolder =
    routeItem && projectByKey?.get(pKey(routeItem.environmentId, routeItem.projectId));
  const revealFolder = routeFolder && sidebarFolderRowId(derivePhysicalProjectKey(routeFolder));
  const revealEnv = routeFolder && `environment:${routeFolder.environmentId}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigation from search, history or the palette reveals the destination's ancestors once
  useLayoutEffect(() => {
    if (enabled && routeRowKey && revealEnv && revealFolder)
      setExpanded([revealEnv, revealFolder], true);
  }, [enabled, routeRowKey, revealEnv, revealFolder, setExpanded]);

  if (!enabled || !threadByKey || !projectByKey) return null;

  const envLabels = new Map(environments.map((e) => [e.environmentId, e.label] as const));
  const inScope = input.scopedProjectKeys
    ? projects.filter((p) => input.scopedProjectKeys!.has(pKey(p.environmentId, p.id)))
    : projects;
  const visibleTree = buildSidebarHierarchy<EnvironmentThreadShell | DraftId>({
    projects: inScope,
    environments: input.scopedProjectKeys
      ? new Map(
          inScope.map((p) => [p.environmentId, envLabels.get(p.environmentId) ?? p.environmentId]),
        )
      : envLabels,
    localEnvironmentId,
    entries: [
      ...input.searchableThreads.map((t) => ({
        environmentId: t.environmentId,
        projectId: t.projectId,
        key: tKey(t),
        activity: Date.parse(resolveThreadActivityTimestamp(t) ?? t.createdAt) || 0,
        value: t,
      })),
      ...input.draftIds.flatMap((id) => {
        const d = draftSessions[id];
        return d
          ? [
              {
                environmentId: d.environmentId,
                projectId: d.projectId,
                key: `draft:${id}`,
                activity: Date.parse(d.createdAt) || 0,
                value: id,
              },
            ]
          : [];
      }),
    ],
  }).map((env) => {
    const key = `environment:${env.id}`,
      open = expanded[key] ?? true;
    return {
      ...env,
      key,
      open,
      folders: !open
        ? []
        : env.folders.map((f) => {
            const rowId = sidebarFolderRowId(f.key),
              fOpen = expanded[rowId] ?? true,
              limit = limits[rowId]?.rows ?? PAGE_SIZE;
            return {
              ...f,
              rowId,
              open: fOpen,
              rows: !fOpen ? [] : f.entries.filter((e, i) => i < limit || e.key === routeRowKey),
            };
          }),
    };
  });

  const orderedRowKeys = input.searchKeys
    ? [...input.searchKeys]
    : visibleTree.flatMap((e) => e.folders.flatMap((f) => f.rows.map((r) => r.key)));
  return {
    localEnvironmentId,
    routeDraftId: input.routeDraftId,
    visibleTree,
    limits,
    setLimits,
    setExpanded,
    orderedRowKeys,
    orderedThreadKeys: orderedRowKeys.filter((k) => threadByKey.has(k)),
    threadByKey,
    sectionByThreadKey: new Map<string, SidebarSection>(
      [...input.baseSections].map(([k, s]) => [k, s === "working" ? "active" : s]),
    ),
    revealThread: (t: EnvironmentThreadShell) => {
      const p = projectByKey.get(pKey(t.environmentId, t.projectId));
      if (p)
        setExpanded(
          [`environment:${t.environmentId}`, sidebarFolderRowId(derivePhysicalProjectKey(p))],
          true,
        );
    },
  };
}

export function CustomSidebarTree(p: {
  tree: NonNullable<ReturnType<typeof useCustomSidebarTree>>;
  renderThreadRow: (
    t: EnvironmentThreadShell,
    section: SidebarSection,
    folderRow: string,
  ) => ReactNode;
  routeDraftComposer: ComposerThreadDraftState | null;
  jumpLabelByKey: ReadonlyMap<string, string> | null;
  onNavigateToDraft: (id: DraftId) => void;
  onDraftContextMenu: (id: DraftId, pos: Pos, src: ContextMenuSource) => void;
  onNewThread: (ref: ScopedProjectRef) => Promise<unknown>;
  onOpenProjectSettings: (g: SidebarProjectSnapshot, ref: ScopedProjectRef) => void;
  onCopyPath: (text: string, ctx: { path: string }) => void;
}) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const projectGroups = useSidebarProjectGroups();
  const terminalLabels = useDraftTerminalLabels();
  const { canPinProjectGroup, setProjectGroupPinned } = useProjectPin();
  const { tree } = p;
  const startNewThread = (proj: Project) => {
    if (isMobile) setOpenMobile(false);
    void p.onNewThread(scopeProjectRef(proj.environmentId, proj.id));
  };
  const groupFor = (proj: Project) =>
    projectGroups.find((g) =>
      g.memberProjectRefs.some(
        (r) => r.environmentId === proj.environmentId && r.projectId === proj.id,
      ),
    );
  const handleFolderMenu = (proj: Project, pos: Pos, src: ContextMenuSource) => {
    const api = readLocalApi();
    const group = groupFor(proj);
    if (!api || !group) return;
    void settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "new-thread", label: gt`New thread` },
          { id: "copy-path", label: gt`Copy path` },
          ...(canPinProjectGroup(group)
            ? [
                group.pinned
                  ? { id: "unpin", label: gt`Unpin project`, icon: "pin-off" }
                  : { id: "pin", label: gt`Pin project`, icon: "pin" },
              ]
            : []),
          { id: "project-settings", label: gt`Project settings`, icon: "settings" },
        ],
        pos,
        src,
      ),
    ).then((clicked) => {
      if (clicked._tag === "Failure") return;
      if (clicked.value === "new-thread") startNewThread(proj);
      else if (clicked.value === "copy-path")
        p.onCopyPath(proj.workspaceRoot, { path: proj.workspaceRoot });
      else if (clicked.value === "pin" || clicked.value === "unpin")
        setProjectGroupPinned(group, clicked.value === "pin");
      else if (clicked.value === "project-settings")
        p.onOpenProjectSettings(group, scopeProjectRef(proj.environmentId, proj.id));
    });
  };

  return (
    <>
      {tree.visibleTree.map((env) => (
        <Fragment key={env.key}>
          <li className="mt-2 list-none first:mt-0">
            <button
              type="button"
              data-sidebar-row={env.key}
              aria-expanded={env.open}
              onClick={() => tree.setExpanded(env.key, !env.open)}
              className="flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-left text-sm font-semibold text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3 shrink-0", !env.open && "-rotate-90")}
              />
              {env.id === tree.localEnvironmentId ? (
                <MonitorIcon aria-hidden className="size-4 shrink-0" />
              ) : (
                <ServerIcon aria-hidden className="size-4 shrink-0" />
              )}
              <span className="truncate">{env.label}</span>
            </button>
          </li>
          {env.folders.map((folder) => {
            const folderThreads = folder.entries.flatMap((e) =>
              typeof e.value === "string" ? [] : [e.value],
            );
            const projectDisplayName =
              groupFor(folder.project)?.displayName ?? folder.project.title;
            return (
              <Fragment key={folder.rowId}>
                <ProjectFolderHeader
                  project={folder.project}
                  parent={env.key}
                  rowId={folder.rowId}
                  collapsed={!folder.open}
                  hiddenThreads={folder.open ? [] : folderThreads}
                  onToggle={() => tree.setExpanded(folder.rowId, !folder.open)}
                  onNewThread={startNewThread}
                  onContextMenu={handleFolderMenu}
                />
                {folder.rows.map(({ key, value }) =>
                  typeof value === "string" ? (
                    <SidebarDraftRow
                      key={key}
                      parent={folder.rowId}
                      draftId={value}
                      routeDraftComposer={p.routeDraftComposer}
                      terminalLabels={terminalLabels}
                      projectDisplayName={projectDisplayName}
                      isActive={value === tree.routeDraftId}
                      jumpLabel={p.jumpLabelByKey?.get(key) ?? null}
                      onNavigate={p.onNavigateToDraft}
                      onContextMenu={p.onDraftContextMenu}
                    />
                  ) : (
                    p.renderThreadRow(value, tree.sectionByThreadKey.get(key)!, folder.rowId)
                  ),
                )}
                {folder.open && (
                  <ProjectHistoryRow
                    parent={folder.rowId}
                    environmentId={env.id}
                    projectIds={folder.projectIds}
                    threads={folderThreads}
                    hidden={folder.entries.length - folder.rows.length}
                    pages={tree.limits[folder.rowId]?.pages ?? 0}
                    onShowMore={(pages) =>
                      tree.setLimits((cur) => ({
                        ...cur,
                        [folder.rowId]: {
                          rows: (cur[folder.rowId]?.rows ?? PAGE_SIZE) + PAGE_SIZE,
                          pages,
                        },
                      }))
                    }
                  />
                )}
              </Fragment>
            );
          })}
        </Fragment>
      ))}
    </>
  );
}
