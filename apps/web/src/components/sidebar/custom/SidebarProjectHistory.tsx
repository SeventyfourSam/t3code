import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { useOlderSettledShelf } from "../../../state/olderSettledShelf";

export const SIDEBAR_PROJECT_PAGE_SIZE = 25;

export function SidebarProjectHistory(props: {
  environmentId: EnvironmentId;
  projectIds: readonly ProjectId[];
  parent: string;
  threads: readonly EnvironmentThreadShell[];
  hidden: number;
  pages: number;
  onShowMore: (pages: number) => void;
}) {
  const gt = useGT();
  const { environmentId, projectIds } = props;
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId, projectIds }],
    expanded: true,
    visibleCount: 0,
    initialPages: new Map([[environmentId, props.pages]]),
  });
  const history = shelf.environments.get(environmentId);
  const exhausted =
    (shelf.pages.get(environmentId) ?? 0) > 0 &&
    history?.pages.status === "ready" &&
    history.pages.frontier === null;
  const unloaded = exhausted ? 0 : shelf.unloadedCount(props.threads);
  const remaining = props.hidden + unloaded;
  if (!remaining && !shelf.loading && !shelf.failed) return null;
  return (
    <li className="list-none">
      <button
        type="button"
        data-sidebar-row={`${props.parent}:more`}
        data-sidebar-parent={props.parent}
        aria-disabled={shelf.loading}
        className="flex h-8 w-full items-center gap-2 rounded-md ps-10 text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover"
        onClick={() => {
          if (shelf.loading) return;
          if (shelf.failed) {
            shelf.retry();
            return;
          }
          const pages = shelf.pages.get(environmentId) ?? 0;
          const loadPage = unloaded > 0 && props.hidden < SIDEBAR_PROJECT_PAGE_SIZE;
          if (loadPage) shelf.grow(new Map([[environmentId, pages + 1]]));
          props.onShowMore(loadPage ? pages + 1 : pages);
        }}
      >
        <ChevronDownIcon aria-hidden className="size-3" />
        {shelf.loading
          ? gt`Loading`
          : shelf.failed
            ? gt`Could not load older threads. Retry`
            : gt`${plural(
                { count: Math.min(remaining, SIDEBAR_PROJECT_PAGE_SIZE) },
                {
                  one: part`Show ${{ count: Math.min(remaining, SIDEBAR_PROJECT_PAGE_SIZE) }} more`,
                  other: part`Show ${{ count: Math.min(remaining, SIDEBAR_PROJECT_PAGE_SIZE) }} more`,
                },
              )}`}
      </button>
    </li>
  );
}
