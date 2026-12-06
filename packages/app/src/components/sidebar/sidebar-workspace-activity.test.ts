import { describe, expect, test } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarStateBucket,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  areAllProjectsCollapsed,
  filterActiveSidebarWorkspaces,
  sortProjectWorkspacesByStatus,
} from "./sidebar-workspace-activity";

function placement(workspaceId: string, projectViewKey = "alpha"): SidebarWorkspacePlacement {
  return {
    workspaceKey: `host:${workspaceId}`,
    serverId: "host",
    workspaceId,
    projectViewKey,
    projectName: projectViewKey,
    projectKind: "git",
    workspaceKind: "worktree",
    name: workspaceId,
  };
}

function entry(workspaceId: string, statusBucket: SidebarStateBucket): SidebarWorkspaceEntry {
  return {
    ...placement(workspaceId),
    projectRootPath: "/repo/alpha",
    workspaceDirectory: `/repo/alpha/${workspaceId}`,
    workspaceDirectoryLabel: workspaceId,
    title: null,
    pinnedAt: null,
    labels: [],
    currentBranch: "main",
    statusBucket,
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

function project(viewKey: string, workspaceIds: string[]): SidebarProjectEntry {
  return {
    viewKey,
    projectName: viewKey,
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: [],
    workspaces: workspaceIds.map((id) => placement(id, viewKey)),
  };
}

function entriesByKey(entries: SidebarWorkspaceEntry[]): Map<string, SidebarWorkspaceEntry> {
  return new Map(entries.map((workspace) => [workspace.workspaceKey, workspace]));
}

describe("sortProjectWorkspacesByStatus", () => {
  test("orders each project needs input, failed, ready to review, working, then done", () => {
    // Incoming order is the Last prompt order, newest first.
    const projects = [project("alpha", ["done-1", "working", "review", "failed", "input"])];
    const entries = entriesByKey([
      entry("done-1", "done"),
      entry("working", "running"),
      entry("review", "attention"),
      entry("failed", "failed"),
      entry("input", "needs_input"),
    ]);

    const sorted = sortProjectWorkspacesByStatus(projects, entries);

    expect(sorted[0]?.workspaces.map((workspace) => workspace.workspaceId)).toEqual([
      "input",
      "failed",
      "review",
      "working",
      "done-1",
    ]);
  });

  test("keeps the incoming Last prompt order between workspaces in the same status", () => {
    const projects = [
      project("alpha", ["newer-done", "older-working", "older-done", "newer-working"]),
    ];
    const entries = entriesByKey([
      entry("newer-done", "done"),
      entry("older-working", "running"),
      entry("older-done", "done"),
      entry("newer-working", "running"),
    ]);

    const sorted = sortProjectWorkspacesByStatus(projects, entries);

    expect(sorted[0]?.workspaces.map((workspace) => workspace.workspaceId)).toEqual([
      "older-working",
      "newer-working",
      "newer-done",
      "older-done",
    ]);
  });

  test("returns the same project when its order does not change", () => {
    const projects = [project("alpha", ["working", "done-1"])];
    const entries = entriesByKey([entry("working", "running"), entry("done-1", "done")]);

    expect(sortProjectWorkspacesByStatus(projects, entries)[0]).toBe(projects[0]);
  });

  test("places a workspace with no status yet after the ones that have one", () => {
    const projects = [project("alpha", ["unknown", "done-1"])];
    const entries = entriesByKey([entry("done-1", "done")]);

    const sorted = sortProjectWorkspacesByStatus(projects, entries);

    expect(sorted[0]?.workspaces.map((workspace) => workspace.workspaceId)).toEqual([
      "done-1",
      "unknown",
    ]);
  });
});

describe("filterActiveSidebarWorkspaces", () => {
  test("keeps every workspace that is not done", () => {
    const workspaces = [
      entry("input", "needs_input"),
      entry("failed", "failed"),
      entry("review", "attention"),
      entry("working", "running"),
      entry("done-1", "done"),
    ];

    expect(
      filterActiveSidebarWorkspaces(workspaces, null).map((workspace) => workspace.workspaceId),
    ).toEqual(["input", "failed", "review", "working"]);
  });

  test("keeps the open workspace visible even when it is done", () => {
    const workspaces = [entry("done-1", "done"), entry("done-2", "done")];

    expect(
      filterActiveSidebarWorkspaces(workspaces, "host:done-2").map(
        (workspace) => workspace.workspaceId,
      ),
    ).toEqual(["done-2"]);
  });
});

describe("areAllProjectsCollapsed", () => {
  test("is true only when every listed project is collapsed", () => {
    expect(areAllProjectsCollapsed(["alpha", "beta"], new Set(["alpha", "beta", "gone"]))).toBe(
      true,
    );
    expect(areAllProjectsCollapsed(["alpha", "beta"], new Set(["alpha"]))).toBe(false);
  });

  test("is false when there are no projects to collapse", () => {
    expect(areAllProjectsCollapsed([], new Set(["alpha"]))).toBe(false);
  });
});
