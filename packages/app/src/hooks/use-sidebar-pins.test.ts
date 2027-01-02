/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/sidebar-workspaces-view-model";
import { splitPinnedSidebarGroups, usePinnedSidebarKeys } from "@/hooks/use-sidebar-pins";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";

function placement(workspaceKey: string): SidebarWorkspacePlacement {
  return {
    workspaceKey,
    serverId: "s1",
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
    projectKey,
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
      unownedWorkspaces: [],
      keys: {
        pinnedWorkspaceKeys: ["w1"],
        pinnedAtByKey: { w1: "2026-01-01T00:00:00Z" },
      },
      pinnedWorkspaceOrder: [],
    });
    expect(result.pinnedChats).toHaveLength(1);
    expect(result.unpinnedProjects).toEqual([{ ...projects[0], workspaces: [] }]);
  });

  it("keeps a genuinely empty project so its new-workspace row stays reachable", () => {
    const projects = [project("p1", [])];
    const result = splitPinnedSidebarGroups({
      projects,
      unownedWorkspaces: [],
      keys: { pinnedWorkspaceKeys: [], pinnedAtByKey: {} },
      pinnedWorkspaceOrder: [],
    });
    expect(result.unpinnedProjects).toHaveLength(1);
  });

  it("keeps remaining chats when only some are pinned", () => {
    const projects = [project("p1", [placement("w1"), placement("w2")])];
    const result = splitPinnedSidebarGroups({
      projects,
      unownedWorkspaces: [],
      keys: {
        pinnedWorkspaceKeys: ["w1"],
        pinnedAtByKey: { w1: "2026-01-01T00:00:00Z" },
      },
      pinnedWorkspaceOrder: [],
    });
    expect(result.pinnedChats.map((w) => w.workspaceKey)).toEqual(["w1"]);
    expect(result.unpinnedProjects[0]?.workspaces.map((w) => w.workspaceKey)).toEqual(["w2"]);
  });

  it("orders pinned chats by most-recently-pinned first", () => {
    const projects = [project("p1", [placement("older"), placement("newer")])];
    const result = splitPinnedSidebarGroups({
      projects,
      unownedWorkspaces: [],
      keys: {
        pinnedWorkspaceKeys: ["older", "newer"],
        pinnedAtByKey: {
          older: "2026-01-01T00:00:00Z",
          newer: "2026-02-01T00:00:00Z",
        },
      },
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
      unownedWorkspaces: [],
      keys: {
        pinnedWorkspaceKeys: ["older", "newer", "new"],
        pinnedAtByKey: {
          older: "2026-01-01T00:00:00Z",
          newer: "2026-02-01T00:00:00Z",
          new: "2026-03-01T00:00:00Z",
        },
      },
      pinnedWorkspaceOrder: ["older", "newer"],
    });

    expect(result.pinnedChats.map((workspace) => workspace.workspaceKey)).toEqual([
      "new",
      "older",
      "newer",
    ]);
  });
});

describe("pinning a workspace with no project", () => {
  function unowned(workspaceKey: string): SidebarWorkspacePlacement {
    return {
      ...placement(workspaceKey),
      projectViewKey: null,
      projectName: null,
      projectKind: null,
      workspaceKind: "directory",
    };
  }

  it("moves it into Pinned and out of the workspaces with no project", () => {
    const result = splitPinnedSidebarGroups({
      projects: [project("p1", [placement("w1")])],
      unownedWorkspaces: [unowned("scratch-a"), unowned("scratch-b")],
      keys: {
        pinnedWorkspaceKeys: ["scratch-a"],
        pinnedAtByKey: { "scratch-a": "2026-01-01T00:00:00Z" },
      },
      pinnedWorkspaceOrder: [],
    });

    expect(result.pinnedChats.map((workspace) => workspace.workspaceKey)).toEqual(["scratch-a"]);
    expect(result.unpinnedUnownedWorkspaces.map((workspace) => workspace.workspaceKey)).toEqual([
      "scratch-b",
    ]);
    expect(result.unpinnedProjects[0]?.workspaces.map((w) => w.workspaceKey)).toEqual(["w1"]);
  });

  it("keeps the same list when none of them is pinned", () => {
    const unownedWorkspaces = [unowned("scratch-a")];
    const result = splitPinnedSidebarGroups({
      projects: [project("p1", [placement("w1")])],
      unownedWorkspaces,
      keys: {
        pinnedWorkspaceKeys: ["w1"],
        pinnedAtByKey: { w1: "2026-01-01T00:00:00Z" },
      },
      pinnedWorkspaceOrder: [],
    });

    expect(result.unpinnedUnownedWorkspaces).toBe(unownedWorkspaces);
  });
});

function makeDescriptor(id: string, pinnedAt?: string): WorkspaceDescriptor {
  return {
    id,
    projectId: "p1",
    projectDisplayName: "Project 1",
    projectRootPath: "/repo/p1",
    workspaceDirectory: `/repo/p1/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    pinnedAt,
  };
}

describe("usePinnedSidebarKeys", () => {
  afterEach(() => {
    act(() => {
      useSessionStore.getState().clearSession("s1");
    });
  });

  it("caches keys and avoids session-store re-renders while disabled", () => {
    act(() => {
      useSessionStore.getState().initializeSession("s1", null as unknown as DaemonClient);
      seedSessionWorkspaces("s1", new Map([["w1", makeDescriptor("w1", "2026-01-01T00:00:00Z")]]));
    });
    const pinnable = {
      projects: [project("p1", [{ ...placement("s1:w1"), workspaceId: "w1" }])],
      unownedWorkspaces: [],
    };
    let renders = 0;

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => {
        renders += 1;
        return usePinnedSidebarKeys(pinnable, { enabled });
      },
      { initialProps: { enabled: true } },
    );

    expect(result.current.pinnedWorkspaceKeys).toEqual(["s1:w1"]);
    const cached = result.current;

    rerender({ enabled: false });
    expect(result.current).toBe(cached);

    renders = 0;
    act(() => {
      seedSessionWorkspaces("s1", new Map([["w1", makeDescriptor("w1", undefined)]]));
    });
    expect(renders).toBe(0);
    expect(result.current).toBe(cached);

    rerender({ enabled: true });
    expect(result.current.pinnedWorkspaceKeys).toEqual([]);
  });
});
