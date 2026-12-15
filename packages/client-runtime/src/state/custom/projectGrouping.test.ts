import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "../models.ts";
import { buildSidebarHierarchy } from "../sidebarHierarchy.ts";

const environmentId = EnvironmentId.make("environment");

function makeProject(
  id: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("buildSidebarHierarchy (custom)", () => {
  it("keeps directory activity within its environment and follows new replies", () => {
    const remote = EnvironmentId.make("remote");
    const app = makeProject("app", "/work/app");
    const copy = makeProject("app", "/work/app", { environmentId: remote });
    const tools = makeProject("tools", "/work/tools");
    const entry = (project: EnvironmentProject, key: string, activity: number) => ({
      environmentId: project.environmentId,
      projectId: project.id,
      key,
      activity,
      value: key,
    });
    const order = (reply: number) =>
      buildSidebarHierarchy({
        environments: new Map([
          [remote, "A server"],
          [environmentId, "Z desktop"],
        ]),
        localEnvironmentId: environmentId,
        projects: [copy, tools, app],
        entries: [
          entry(copy, "remote work", 50),
          entry(tools, "tools work", 30),
          entry(app, "older chat", reply),
          entry(app, "newer chat", 20),
        ],
      }).map((env) => [
        env.id,
        env.folders.map((folder) => [folder.project.id, folder.entries.map((row) => row.value)]),
      ]);
    expect(order(10)).toEqual([
      [
        environmentId,
        [
          ["tools", ["tools work"]],
          ["app", ["newer chat", "older chat"]],
        ],
      ],
      [remote, [["app", ["remote work"]]]],
    ]);
    expect(order(40)[0]).toEqual([
      environmentId,
      [
        ["app", ["older chat", "newer chat"]],
        ["tools", ["tools work"]],
      ],
    ]);
  });
});
