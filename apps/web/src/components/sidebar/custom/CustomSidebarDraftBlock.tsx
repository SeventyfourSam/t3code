import type { ContextMenuSource } from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { SquarePenIcon, XIcon } from "lucide-react";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  DraftId,
  useComposerDraftStore,
  type ComposerThreadDraftState,
} from "~/composerDraftStore";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { discardComposerDraft } from "~/lib/discardComposerDraft";
import { terminalContextDisplayLabels } from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { resolveSidebarRowAccessibility } from "../../Sidebar.logic";
import { draftTerminalLabel } from "../SidebarDraftBlock";
import {
  draftPenClassName,
  draftSurfaceClassName,
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
} from "../SidebarThreadRow";

const EMPTY_COMPOSER_PARTS = {
  prompt: "",
  images: [],
  persistedAttachments: [],
  files: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
} as const;

const SidebarDraftRow = memo(function SidebarDraftRow(props: {
  parent: string;
  draftId: DraftId;
  composer: ComposerThreadDraftState | null;
  terminalLabel: string | null;
  projectDisplayName: string | null;
  isActive: boolean;
  jumpLabel: string | null;
  onNavigate: (draftId: DraftId) => void;
  onDiscard: (draftId: DraftId) => void;
  onContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { draftId, onContextMenu, onDiscard, onNavigate } = props;
  const composer = props.composer ?? EMPTY_COMPOSER_PARTS;
  const gt = useGT();
  const resolve = useMessages();
  const terminalLabels = terminalContextDisplayLabels(composer.terminalContexts, resolve);
  const promptPreview =
    assistantCitationsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(
          composer.prompt,
          (occurrence) =>
            (occurrence.kind === "terminal"
              ? terminalLabels.get(occurrence.contextId)
              : undefined) ?? occurrence.label,
        ),
      ),
    )
      .trim()
      .split("\n", 1)[0] ?? "";
  const attachmentCount =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  const preview =
    promptPreview.length > 0
      ? promptPreview
      : attachmentCount === 0 && props.terminalLabel !== null
        ? props.terminalLabel
        : gt`${plural(
            { count: attachmentCount },
            {
              one: part`${{ count: attachmentCount }} attachment`,
              other: part`${{ count: attachmentCount }} attachments`,
            },
          )}`;
  const accessibility = resolveSidebarRowAccessibility({
    title: preview,
    statusLabel: gt`Unsent draft`,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if ((event.target as HTMLElement).closest("button")) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onContextMenu(draftId, { x: rect.left, y: rect.bottom }, "keyboard");
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onNavigate(draftId);
    }
  };
  return (
    <li className="ms-8 list-none py-0.5">
      <div
        role="button"
        tabIndex={0}
        data-sidebar-parent={props.parent}
        data-sidebar-row={`draft:${draftId}`}
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        data-testid="sidebar-draft-row"
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : draftSurfaceClassName,
        )}
        onClick={() => onNavigate(draftId)}
        onContextMenu={(event: ReactMouseEvent) => {
          event.preventDefault();
          onContextMenu(
            draftId,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        onKeyDown={handleKeyDown}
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
              props.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
            )}
          >
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt`Discard draft`}
                  onClick={(event: ReactMouseEvent) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onDiscard(draftId);
                  }}
                  className="pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              }
              label={<T>Discard draft</T>}
            />
            {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
          </span>
        </div>
      </div>
    </li>
  );
});

export const SidebarDraftBlock = memo(function SidebarDraftBlock(props: {
  parent: string;
  draftIds: readonly DraftId[];
  routeDraftComposer: ComposerThreadDraftState | null;
  terminalLabels: ReadonlyMap<string, string>;
  jumpLabelByDraftId: ReadonlyMap<DraftId, string> | null;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  routeDraftId: string | null;
  onNavigateToDraft: (draftId: DraftId) => void;
  onDraftContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftsByThreadKey = useComposerDraftStore(
    useShallow((store) =>
      Object.fromEntries(
        props.draftIds.flatMap((draftId) =>
          draftId === props.routeDraftId && props.routeDraftComposer !== null
            ? []
            : [[draftId, store.draftsByThreadKey[draftId]] as const],
        ),
      ),
    ),
  );
  const drafts = props.draftIds.flatMap((draftId) => {
    const session = draftThreadsByThreadKey[draftId];
    const composer =
      (draftId === props.routeDraftId ? props.routeDraftComposer : null) ??
      draftsByThreadKey[draftId] ??
      null;
    return session ? [{ draftId, session, composer }] : [];
  });
  if (drafts.length === 0) return null;
  return (
    <>
      {drafts.map(({ composer, draftId, session }) => (
        <SidebarDraftRow
          parent={props.parent}
          key={draftId}
          draftId={draftId}
          composer={composer}
          terminalLabel={draftTerminalLabel(session, props.terminalLabels)}
          projectDisplayName={
            props.projectDisplayNameByKey.get(`${session.environmentId}:${session.projectId}`) ??
            null
          }
          isActive={draftId === props.routeDraftId}
          jumpLabel={props.jumpLabelByDraftId?.get(draftId) ?? null}
          onNavigate={props.onNavigateToDraft}
          onDiscard={discardComposerDraft}
          onContextMenu={props.onDraftContextMenu}
        />
      ))}
    </>
  );
});
