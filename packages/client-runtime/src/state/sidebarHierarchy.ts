/**
 * Pure builder grouping sidebar entries into a 3-level Environment -> physical Project -> Entry
 * tree sorted by recency. Consumed by web `components/sidebar/custom/CustomSidebar.tsx` and mobile
 * `features/threads/custom/CustomThreadNavigationSidebar.tsx`.
 */
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { EnvironmentProject } from "./models.ts";
import { derivePhysicalProjectKey } from "./projectGrouping.ts";

export interface SidebarEntry<T> {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly key: string;
  readonly activity: number;
  readonly value: T;
}

const byActivity = (a: { activity: number; key: string }, b: { activity: number; key: string }) =>
  b.activity - a.activity || a.key.localeCompare(b.key);

// Collapses duplicate project records sharing one physical workspace root into a single folder,
// prefers an unarchived project as representative, and pins `localEnvironmentId` first.
export function buildSidebarHierarchy<T>(input: {
  readonly environments: ReadonlyMap<EnvironmentId, string>;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly projects: readonly EnvironmentProject[];
  readonly entries: readonly SidebarEntry<T>[];
}) {
  const mkFolder = (key: string, project: EnvironmentProject) => ({
    key,
    project,
    projectIds: [] as ProjectId[],
    entries: [] as SidebarEntry<T>[],
    activity: 0,
  });
  type Folder = ReturnType<typeof mkFolder>;
  const folders = new Map<string, Folder>();
  const byProject = new Map<string, Folder>();
  const envs = new Map(
    [...input.environments].map(([id, label]) => [id, { id, label, folders: [] as Folder[] }]),
  );
  for (const p of input.projects) {
    const key = derivePhysicalProjectKey(p);
    let f = folders.get(key);
    if (!f) {
      folders.set(key, (f = mkFolder(key, p)));
      let env = envs.get(p.environmentId);
      if (!env)
        envs.set(
          p.environmentId,
          (env = { id: p.environmentId, label: p.environmentId, folders: [] }),
        );
      env.folders.push(f);
    }
    if (f.project.archivedAt && !p.archivedAt) f.project = p;
    f.projectIds.push(p.id);
    byProject.set(`${p.environmentId}:${p.id}`, f);
  }
  for (const e of input.entries)
    byProject.get(`${e.environmentId}:${e.projectId}`)?.entries.push(e);
  for (const f of folders.values()) {
    f.entries.sort(byActivity);
    f.activity =
      f.entries[0]?.activity ?? (Date.parse(f.project.updatedAt ?? f.project.createdAt) || 0);
  }
  for (const env of envs.values()) env.folders.sort(byActivity);
  return [...envs.values()].sort(
    (a, b) =>
      Number(b.id === input.localEnvironmentId) - Number(a.id === input.localEnvironmentId) ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );
}
