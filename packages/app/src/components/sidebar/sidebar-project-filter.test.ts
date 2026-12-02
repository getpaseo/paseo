import { describe, expect, test } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  buildProjectFilterOptions,
  filterWorkspacesByProjects,
  resolveActiveProjectFilters,
} from "./sidebar-project-filter";

function project(viewKey: string, projectName = viewKey, projectKey?: string): SidebarProjectEntry {
  return {
    viewKey,
    projectKey,
    projectName,
    projectKind: "git",
    iconWorkingDir: "/repo",
    hosts: [],
    workspaces: [],
  };
}

function workspace(workspaceId: string, projectViewKey: string): SidebarWorkspaceEntry {
  return {
    workspaceKey: `host:${workspaceId}`,
    serverId: "host",
    workspaceId,
    projectViewKey,
    projectName: projectViewKey,
    projectRootPath: `/repo/${projectViewKey}`,
    workspaceDirectory: `/repo/${projectViewKey}/${workspaceId}`,
    workspaceDirectoryLabel: workspaceId,
    projectKind: "git",
    workspaceKind: "worktree",
    name: workspaceId,
    title: null,
    pinnedAt: null,
    labels: [],
    currentBranch: "main",
    statusBucket: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
  };
}

describe("resolveActiveProjectFilters", () => {
  const options = buildProjectFilterOptions([project("alpha"), project("beta")]);

  test("reads an empty stored filter as every project", () => {
    expect(resolveActiveProjectFilters([], options)).toEqual({ keys: [], viewKeys: [] });
  });

  test("keeps only the keys that still name a project it can see", () => {
    expect(resolveActiveProjectFilters(["alpha", "gone"], options)).toEqual({
      keys: ["alpha"],
      viewKeys: ["alpha"],
    });
    expect(resolveActiveProjectFilters(["alpha", "beta"], options)).toEqual({
      keys: ["alpha", "beta"],
      viewKeys: ["alpha", "beta"],
    });
  });

  // Nothing deletes the stored keys, so a filter naming only projects on a host that has not
  // connected yet must go inert rather than blank the sidebar. It comes back with the host.
  test("goes inert instead of matching nothing", () => {
    expect(resolveActiveProjectFilters(["gone"], options)).toEqual({ keys: [], viewKeys: [] });
    expect(resolveActiveProjectFilters(["alpha"], [])).toEqual({ keys: [], viewKeys: [] });
  });

  test("one repository option covers every checkout and keeps same-name forks separate", () => {
    const repo = "remote:git.example/acme/app";
    const fork = "remote:git.example/fork/app";
    const repositoryOptions = buildProjectFilterOptions([
      project("host-a-feature", "app-feature", repo),
      project("host-a-main", "app", repo),
      project(repo, "app", repo),
      project(fork, "app", fork),
      project("directory", "app"),
    ]);
    expect(
      repositoryOptions.map((option) => [option.key, option.project.projectName, option.viewKeys]),
    ).toEqual([
      [repo, "app", ["host-a-feature", "host-a-main", repo]],
      [fork, "app", [fork]],
      ["directory", "app", ["directory"]],
    ]);
    for (const stored of ["host-a-feature", repo]) {
      const active = resolveActiveProjectFilters([stored], repositoryOptions);
      expect(active).toEqual({ keys: [repo], viewKeys: ["host-a-feature", "host-a-main", repo] });
      expect(
        filterWorkspacesByProjects({
          workspaces: [
            workspace("a", "host-a-feature"),
            workspace("b", repo),
            workspace("c", fork),
          ],
          projectFilters: active.viewKeys,
        }).map((row) => row.workspaceId),
      ).toEqual(["a", "b"]);
    }
  });
});

describe("filterWorkspacesByProjects", () => {
  const workspaces = [
    workspace("one", "alpha"),
    workspace("two", "alpha"),
    workspace("three", "beta"),
  ];

  function filtered(projectFilters: string[]) {
    return filterWorkspacesByProjects({ workspaces, projectFilters }).map(
      (entry) => entry.workspaceId,
    );
  }

  test("keeps every workspace when nothing is pinned", () => {
    expect(filtered([])).toEqual(["one", "two", "three"]);
  });

  test("keeps the workspaces of the pinned projects", () => {
    expect(filtered(["alpha"])).toEqual(["one", "two"]);
    expect(filtered(["beta"])).toEqual(["three"]);
    expect(filtered(["alpha", "beta"])).toEqual(["one", "two", "three"]);
  });

  test("keeps nothing for a project with no workspaces", () => {
    expect(filtered(["gamma"])).toEqual([]);
  });
});
