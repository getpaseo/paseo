import { resolveSidebarJumpProject, useSidebarJump } from "./sidebar-jump";
import { describe, expect, test } from "vitest";
import type { ProjectSummary } from "@/utils/projects";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { revealSidebarProject, reconcileSidebarProjectFilters } from "./project-reveal";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { filterWorkspacesByProjects, resolveActiveProjectFilters } from "./sidebar-project-filter";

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
    expect(resolveActiveProjectFilters([], new Set(["alpha", "beta"]))).toEqual([]);
  });

  test("keeps only the keys that still name a project it can see", () => {
    expect(resolveActiveProjectFilters(["alpha", "gone"], new Set(["alpha", "beta"]))).toEqual([
      "alpha",
    ]);
    expect(resolveActiveProjectFilters(["alpha", "beta"], new Set(["alpha", "beta"]))).toEqual([
      "alpha",
      "beta",
    ]);
  });

  // Nothing deletes the stored keys, so a filter naming only projects on a host that has not
  // connected yet must go inert rather than blank the sidebar. It comes back with the host.
  test("goes inert instead of matching nothing", () => {
    expect(resolveActiveProjectFilters(["alpha"], new Set(["beta"]))).toEqual([]);
    expect(resolveActiveProjectFilters(["alpha"], new Set())).toEqual([]);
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

test("a jump only extends an allowlist that is active after selecting the project's host", () => {
  function project(viewKey: string, serverId: string): ProjectSummary {
    return {
      viewKey,
      projectName: viewKey,
      hostCount: 1,
      onlineHostCount: 1,
      totalWorkspaceCount: 0,
      hosts: [
        {
          serverId,
          projectId: viewKey,
          projectName: viewKey,
          projectCustomName: null,
          serverName: serverId,
          isOnline: true,
          repoRoot: "/" + viewKey,
          worktreeSupport: "supported",
          workspaceCount: 0,
          workspaces: [],
        },
      ],
    };
  }
  const b = project("b", "host-b");
  const c = project("c", "host-b");
  const catalog = [b, c].map(({ viewKey, hosts }) => ({ viewKey, hosts, workspaces: [] }));
  // Cmd-K's globally allocated key can differ from the filtered sidebar's key.
  const selected = { ...b, viewKey: "b:collision" };
  const previous = useSidebarViewStore.getState();
  try {
    useSidebarViewStore.setState({ hostFilters: ["host-b"], projectFilters: ["a"] });
    revealSidebarProject(selected, { isCompact: false, docked: true });
    const pending = useSidebarJump.getState().pending;
    if (pending?.kind !== "project") throw new Error("Expected a project jump");
    const target = resolveSidebarJumpProject(pending, catalog);
    expect(target?.viewKey).toBe("b");
    reconcileSidebarProjectFilters(target!.viewKey, catalog, new Map());
    expect(useSidebarViewStore.getState().projectFilters).toEqual(["a"]);
    useSidebarViewStore.setState({ hostFilters: ["host-a"], projectFilters: ["c"] });
    revealSidebarProject(selected, { isCompact: false, docked: true });
    reconcileSidebarProjectFilters(b.viewKey, catalog.slice(1), new Map());
    expect(useSidebarViewStore.getState().projectFilters).toEqual(["c"]);
    reconcileSidebarProjectFilters(b.viewKey, catalog, new Map());
    expect(useSidebarViewStore.getState().hostFilters).toContain("host-b");
    expect(useSidebarViewStore.getState().projectFilters).toEqual(["c", "b"]);
  } finally {
    useSidebarViewStore.setState(previous);
    useSidebarJump.setState({ pending: null });
  }
});

test("a late directory entry reconciles only the filters that still hide the heading", () => {
  const row = { ...workspace("one", "beta"), labels: ["urgent"], background: true };
  const catalog = [{ viewKey: "beta", workspaces: [row] }];
  const previous = useSidebarViewStore.getState();
  try {
    const labelFilter = { ...previous.labelFilter, labels: ["urgent"] };
    useSidebarViewStore.setState({ showBackground: false, labelFilter });
    reconcileSidebarProjectFilters("beta", catalog, new Map());
    expect(useSidebarViewStore.getState().showBackground).toBe(false);
    expect(useSidebarViewStore.getState().labelFilter).toEqual(labelFilter);
    reconcileSidebarProjectFilters("beta", catalog, new Map([[row.workspaceKey, row]]));
    expect(useSidebarViewStore.getState().showBackground).toBe(true);
    expect(useSidebarViewStore.getState().labelFilter).toEqual(labelFilter);
  } finally {
    useSidebarViewStore.setState(previous);
  }
});
