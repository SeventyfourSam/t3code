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

export function buildSidebarHierarchy<T>(input: {
  readonly environments: ReadonlyMap<EnvironmentId, string>;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly projects: readonly EnvironmentProject[];
  readonly entries: readonly SidebarEntry<T>[];
}) {
  type Folder = {
    key: string;
    project: EnvironmentProject;
    projectIds: ProjectId[];
    entries: SidebarEntry<T>[];
    activity: number;
  };
  const folders = new Map<string, Folder>();
  const byProjectId = new Map<string, Folder>();
  const environments = new Map(
    [...input.environments].map(([id, label]) => [id, { id, label, folders: [] as Folder[] }]),
  );
  for (const project of input.projects) {
    const key = derivePhysicalProjectKey(project);
    let folder = folders.get(key);
    if (!folder) {
      folder = { key, project, projectIds: [], entries: [], activity: 0 };
      folders.set(key, folder);
      let environment = environments.get(project.environmentId);
      if (!environment) {
        environment = { id: project.environmentId, label: project.environmentId, folders: [] };
        environments.set(environment.id, environment);
      }
      environment.folders.push(folder);
    }
    if (folder.project.archivedAt && !project.archivedAt) folder.project = project;
    folder.projectIds.push(project.id);
    byProjectId.set(`${project.environmentId}:${project.id}`, folder);
  }
  for (const entry of input.entries) {
    byProjectId.get(`${entry.environmentId}:${entry.projectId}`)?.entries.push(entry);
  }
  for (const folder of folders.values()) {
    folder.entries.sort((a, b) => b.activity - a.activity || a.key.localeCompare(b.key));
    folder.activity =
      folder.entries[0]?.activity ??
      (Date.parse(folder.project.updatedAt ?? folder.project.createdAt) || 0);
  }
  for (const environment of environments.values()) {
    environment.folders.sort((a, b) => b.activity - a.activity || a.key.localeCompare(b.key));
  }
  return [...environments.values()].sort(
    (a, b) =>
      Number(b.id === input.localEnvironmentId) - Number(a.id === input.localEnvironmentId) ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );
}
