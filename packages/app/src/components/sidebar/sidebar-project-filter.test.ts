import { describe, expect, test } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import {
  resolveActiveProjectFilters,
  resolveSidebarProjectFilterHosts,
  toggleSidebarProjectFilter,
  upgradeSidebarProjectFilters,
} from "@/projects/sidebar-project-filter";
import { filterWorkspacesByProjects } from "./sidebar-project-filter";

const alpha = { viewKey: "alpha", hosts: [{ serverId: "desktop", projectId: "app " }] };
const beta = { viewKey: "beta", hosts: [{ serverId: "laptop", projectId: "app " }] };
const gamma = { viewKey: "gamma", hosts: [{ serverId: "desktop", projectId: "other" }] };
const linked = { viewKey: "linked", hosts: [...alpha.hosts, ...beta.hosts] };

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
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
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
  test("reads an empty stored filter as every project", () => {
    expect(resolveActiveProjectFilters([], [alpha, beta])).toEqual([]);
  });

  test("keeps only the keys that still name a project it can see", () => {
    expect(resolveActiveProjectFilters(["alpha", "gone"], [alpha, beta])).toEqual(["alpha"]);
    expect(resolveActiveProjectFilters(["alpha", "beta"], [alpha, beta])).toEqual([
      "alpha",
      "beta",
    ]);
  });

  // Nothing deletes the stored keys, so a filter naming only projects on a host that has not
  // connected yet must go inert rather than blank the sidebar. It comes back with the host.
  test("goes inert instead of matching nothing", () => {
    expect(resolveActiveProjectFilters(alpha.hosts, [beta])).toEqual([]);
    expect(resolveActiveProjectFilters(alpha.hosts, [])).toEqual([]);
  });

  test("follows only the selected members through link and unlink with another project selected", () => {
    const filters = [...alpha.hosts, ...gamma.hosts];
    expect(resolveActiveProjectFilters(filters, [linked, gamma])).toEqual(["linked", "gamma"]);
    expect(resolveActiveProjectFilters(filters, [alpha, beta, gamma])).toEqual(["alpha", "gamma"]);
  });

  test("selects both placements of a linked row and can clear that row after regrouping", () => {
    const filters = toggleSidebarProjectFilter(gamma.hosts, linked);
    expect(resolveActiveProjectFilters(filters, [alpha, beta, gamma])).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(toggleSidebarProjectFilter(filters, { ...linked, viewKey: "regrouped" })).toEqual(
      gamma.hosts,
    );
  });

  test("saves and clears the full group from a row scoped to one host", () => {
    const fullHosts = resolveSidebarProjectFilterHosts(alpha, [linked, gamma]);
    const filters = toggleSidebarProjectFilter(gamma.hosts, alpha, fullHosts);

    expect(filters).toEqual([...gamma.hosts, ...linked.hosts]);
    expect(resolveActiveProjectFilters(filters, [beta])).toEqual(["beta"]);
    expect(toggleSidebarProjectFilter(filters, alpha, fullHosts)).toEqual(gamma.hosts);
  });

  test("selects an unchecked row even if a hidden group member is already selected", () => {
    const filters = toggleSidebarProjectFilter(beta.hosts, alpha, linked.hosts);

    expect(filters).toEqual([...beta.hosts, ...alpha.hosts]);
    expect(resolveActiveProjectFilters(filters, [alpha])).toEqual(["alpha"]);
  });

  test("upgrades only legacy keys whose placements have loaded", () => {
    const filters = ["alpha", "gamma"];
    expect(upgradeSidebarProjectFilters(filters, [])).toBe(filters);
    const upgraded = upgradeSidebarProjectFilters(filters, [alpha]);
    expect(upgraded).toEqual([...alpha.hosts, "gamma"]);
    expect(resolveActiveProjectFilters(upgraded, [linked, gamma])).toEqual(["linked", "gamma"]);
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
