import { describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/sidebar-workspaces-view-model";
import { planPinnedSidebarReorder, splitPinnedSidebarGroups } from "@/hooks/use-sidebar-pins";

function placement(workspaceKey: string, serverId = "s1"): SidebarWorkspacePlacement {
  return {
    workspaceKey,
    serverId,
    workspaceId: workspaceKey,
    projectViewKey: "p1",
    projectName: "Project 1",
    projectKind: "git",
    workspaceKind: "worktree",
    name: workspaceKey,
  };
}

function project(projectKey: string, workspaces: SidebarWorkspacePlacement[]): SidebarProjectEntry {
  return {
    viewKey: projectKey,
    projectName: projectKey,
    projectKind: "git",
    iconWorkingDir: "",
    hosts: [],
    workspaces,
  };
}

describe("splitPinnedSidebarGroups", () => {
  it("keeps the project shell reachable when every chat is pinned", () => {
    const only = placement("w1");
    const projects = [project("p1", [only])];
    const result = splitPinnedSidebarGroups({
      projects,
      allProjects: projects,
      keys: {
        pinnedWorkspaceKeys: ["w1"],
        pinnedSortKeyByKey: {},
        pinnedAtByKey: { w1: "2026-01-01T00:00:00Z" },
      },
      syncedHostIds: new Set(),
      pinnedWorkspaceOrder: [],
    });
    expect(result.pinnedChats).toHaveLength(1);
    expect(result.unpinnedProjects).toEqual([{ ...projects[0], workspaces: [] }]);
  });

  it("keeps a genuinely empty project so its new-workspace row stays reachable", () => {
    const projects = [project("p1", [])];
    const result = splitPinnedSidebarGroups({
      projects,
      allProjects: projects,
      keys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {}, pinnedSortKeyByKey: {} },
      syncedHostIds: new Set(),
      pinnedWorkspaceOrder: [],
    });
    expect(result.unpinnedProjects).toHaveLength(1);
  });

  it("keeps remaining chats when only some are pinned", () => {
    const projects = [project("p1", [placement("w1"), placement("w2")])];
    const result = splitPinnedSidebarGroups({
      projects,
      allProjects: projects,
      keys: {
        pinnedWorkspaceKeys: ["w1"],
        pinnedSortKeyByKey: {},
        pinnedAtByKey: { w1: "2026-01-01T00:00:00Z" },
      },
      syncedHostIds: new Set(),
      pinnedWorkspaceOrder: [],
    });
    expect(result.pinnedChats.map((w) => w.workspaceKey)).toEqual(["w1"]);
    expect(result.unpinnedProjects[0]?.workspaces.map((w) => w.workspaceKey)).toEqual(["w2"]);
  });

  it("orders pinned chats by most-recently-pinned first", () => {
    const projects = [project("p1", [placement("older"), placement("newer")])];
    const result = splitPinnedSidebarGroups({
      projects,
      allProjects: projects,
      keys: {
        pinnedWorkspaceKeys: ["older", "newer"],
        pinnedSortKeyByKey: {},
        pinnedAtByKey: {
          older: "2026-01-01T00:00:00Z",
          newer: "2026-02-01T00:00:00Z",
        },
      },
      syncedHostIds: new Set(),
      pinnedWorkspaceOrder: [],
    });

    expect(result.pinnedChats.map((workspace) => workspace.workspaceKey)).toEqual([
      "newer",
      "older",
    ]);
  });

  it("applies the saved order while keeping a newly pinned chat first", () => {
    const projects = [project("p1", [placement("older"), placement("newer"), placement("new")])];
    const result = splitPinnedSidebarGroups({
      projects,
      allProjects: projects,
      keys: {
        pinnedWorkspaceKeys: ["older", "newer", "new"],
        pinnedSortKeyByKey: {},
        pinnedAtByKey: {
          older: "2026-01-01T00:00:00Z",
          newer: "2026-02-01T00:00:00Z",
          new: "2026-03-01T00:00:00Z",
        },
      },
      syncedHostIds: new Set(),
      pinnedWorkspaceOrder: ["older", "newer"],
    });

    expect(result.pinnedChats.map((workspace) => workspace.workspaceKey)).toEqual([
      "new",
      "older",
      "newer",
    ]);
  });
});

describe("combined host pin order", () => {
  const a = placement("a", "s1");
  const b = placement("b", "s2");
  const hidden = placement("hidden", "s1");
  const legacy = placement("legacy", "old");
  const now = "2026-03-06T00:00:00.000Z";
  const timestamps = {
    a: "2026-03-04T00:00:00.000Z",
    hidden: "2026-03-03T00:00:00.000Z",
    b: "2026-03-02T00:00:00.000Z",
    legacy: "2026-03-01T00:00:00.000Z",
  };
  const syncedHostIds = new Set(["s1", "s2"]);

  function groups(
    options: {
      rows?: SidebarWorkspacePlacement[];
      visible?: SidebarWorkspacePlacement[];
      localOrder?: string[];
      sortKeys?: Record<string, string>;
    } = {},
  ) {
    const rows = options.rows ?? [a, b];
    return splitPinnedSidebarGroups({
      projects: [project("p1", options.visible ?? rows)],
      allProjects: [project("p1", rows)],
      keys: {
        pinnedWorkspaceKeys: rows.map(({ workspaceKey }) => workspaceKey),
        pinnedAtByKey: timestamps,
        pinnedSortKeyByKey: options.sortKeys ?? {},
      },
      pinnedWorkspaceOrder: options.localOrder ?? [],
      syncedHostIds,
    });
  }

  it("moves a one-pin host ahead of a newer pin with one host write", () => {
    const current = groups({ localOrder: ["b", "a"] });
    expect(current.pinnedChats).toEqual([a, b]);
    const plan = planPinnedSidebarReorder({
      current,
      reordered: [b, a],
      localOrder: [],
      movedKey: "b",
      now,
    });
    expect(plan).toEqual({ keysByHost: new Map([["s2", { b: now }]]), localOrder: null });
    expect(groups({ sortKeys: { b: now }, localOrder: ["a", "b"] }).pinnedChats).toEqual([b, a]);
  });

  it("uses code-unit order for keys and deterministic workspace ties", () => {
    expect(groups({ sortKeys: { a: "Z", b: "a" } }).pinnedChats).toEqual([b, a]);
    expect(groups({ sortKeys: { a: now, b: now } }).pinnedChats).toEqual([a, b]);
  });

  it("keeps a filtered-out pin in its slot and sends the visible changes to their owners", () => {
    const current = groups({ rows: [a, b, hidden], visible: [a, b] });
    expect(current.allPinnedChats).toEqual([a, hidden, b]);
    const { keysByHost } = planPinnedSidebarReorder({
      current,
      reordered: [b, a],
      localOrder: [],
      movedKey: "b",
      now,
    });
    const keyA = keysByHost.get("s1")?.a;
    const keyB = keysByHost.get("s2")?.b;
    expect(keyA! < timestamps.hidden).toBe(true);
    expect(keyB).toBe(now);
    expect(keysByHost.get("s1")).toEqual({ a: keyA });
    expect(
      groups({ rows: [a, b, hidden], sortKeys: { a: keyA!, b: keyB! } }).allPinnedChats,
    ).toEqual([b, hidden, a]);
  });

  it("uses device slots for old hosts without letting them reorder the synced pins", () => {
    const rows = [a, b, legacy];
    const current = groups({ rows });
    const plan = planPinnedSidebarReorder({
      current,
      reordered: [legacy, a, b],
      localOrder: [],
      movedKey: "legacy",
      now,
    });
    expect(plan.keysByHost.size).toBe(0);
    expect(plan.localOrder).toEqual(["legacy", "a", "b"]);
    const sortKeys = { b: now, legacy: "~" };
    expect(groups({ rows, sortKeys, localOrder: plan.localOrder! }).pinnedChats).toEqual([
      legacy,
      b,
      a,
    ]);
    expect(groups({ rows, sortKeys }).pinnedChats).toEqual([b, a, legacy]);
  });
});
