/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyStoredOrdering,
  type SidebarProjectEntry,
  type SidebarWorkspacePlacement,
} from "@/hooks/sidebar-workspaces-view-model";
import {
  collectSidebarPinServerIds,
  splitPinnedSidebarGroups,
  usePinnedSidebarKeys,
  type PinnedSidebarGroups,
  type PinnedSidebarKeys,
} from "@/hooks/use-sidebar-pins";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";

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
    projectKey,
    projectName: projectKey,
    projectKind: "git",
    iconWorkingDir: "",
    hosts: [],
    workspaces,
  };
}

function baselineSplitPinnedSidebarGroups(input: {
  projects: SidebarProjectEntry[];
  unownedWorkspaces: SidebarWorkspacePlacement[];
  keys: PinnedSidebarKeys;
  pinnedWorkspaceOrder: string[];
}): PinnedSidebarGroups {
  const { projects, unownedWorkspaces, keys, pinnedWorkspaceOrder } = input;
  if (keys.pinnedWorkspaceKeys.length === 0) {
    return {
      pinnedChats: [],
      unpinnedProjects: projects,
      unpinnedUnownedWorkspaces: unownedWorkspaces,
    };
  }
  const pinnedWorkspaceKeySet = new Set(keys.pinnedWorkspaceKeys);
  const pinnedChats: SidebarWorkspacePlacement[] = [];
  const unpinnedProjects: SidebarProjectEntry[] = [];

  for (const currentProject of projects) {
    for (const workspace of currentProject.workspaces) {
      if (pinnedWorkspaceKeySet.has(workspace.workspaceKey)) {
        pinnedChats.push(workspace);
      }
    }
    const workspaces = currentProject.workspaces.filter(
      (workspace) => !pinnedWorkspaceKeySet.has(workspace.workspaceKey),
    );
    unpinnedProjects.push(
      workspaces.length === currentProject.workspaces.length
        ? currentProject
        : { ...currentProject, workspaces },
    );
  }
  for (const workspace of unownedWorkspaces) {
    if (pinnedWorkspaceKeySet.has(workspace.workspaceKey)) {
      pinnedChats.push(workspace);
    }
  }
  const unpinnedUnownedWorkspaces = unownedWorkspaces.filter(
    (workspace) => !pinnedWorkspaceKeySet.has(workspace.workspaceKey),
  );

  pinnedChats.sort((a, b) =>
    (keys.pinnedAtByKey[b.workspaceKey] ?? "").localeCompare(
      keys.pinnedAtByKey[a.workspaceKey] ?? "",
    ),
  );

  return {
    pinnedChats: applyStoredOrdering({
      items: pinnedChats,
      storedOrder: pinnedWorkspaceOrder,
      getKey: (workspace) => workspace.workspaceKey,
    }),
    unpinnedProjects,
    unpinnedUnownedWorkspaces,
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
    expect(result.unpinnedProjects).toBe(projects);
  });

  it("reuses exact project object references for projects with zero pinned workspaces", () => {
    const untouchedA = project("p1", [placement("a1"), placement("a2")]);
    const partial = project("p2", [placement("b1"), placement("b2"), placement("b3")]);
    const untouchedEmpty = project("p3", []);
    const allPinned = project("p4", [placement("d1"), placement("d2")]);
    const projects = [untouchedA, partial, untouchedEmpty, allPinned];

    const result = splitPinnedSidebarGroups({
      projects,
      unownedWorkspaces: [],
      keys: {
        pinnedWorkspaceKeys: ["b2", "d1", "d2"],
        pinnedAtByKey: {
          b2: "2026-01-02T00:00:00Z",
          d1: "2026-01-01T00:00:00Z",
          d2: "2026-01-03T00:00:00Z",
        },
      },
      pinnedWorkspaceOrder: [],
    });

    expect(result.unpinnedProjects[0]).toBe(untouchedA);
    expect(result.unpinnedProjects[1]).not.toBe(partial);
    expect(result.unpinnedProjects[1]?.workspaces.map((w) => w.workspaceKey)).toEqual(["b1", "b3"]);
    expect(result.unpinnedProjects[2]).toBe(untouchedEmpty);
    expect(result.unpinnedProjects[3]).not.toBe(allPinned);
    expect(result.unpinnedProjects[3]?.workspaces).toEqual([]);
    expect(result.pinnedChats.map((w) => w.workspaceKey)).toEqual(["d2", "b2", "d1"]);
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

  it("handles fractional ISO-8601 timestamps, missing timestamps, and exact ties identically to baseline", () => {
    const projects = [
      project("p1", [
        placement("tie-1"),
        placement("missing-1"),
        placement("ms-1"),
        placement("sec-exact"),
        placement("tie-2"),
        placement("ms-2"),
        placement("missing-2"),
      ]),
    ];
    const input = {
      projects,
      unownedWorkspaces: [],
      keys: {
        pinnedWorkspaceKeys: [
          "tie-1",
          "missing-1",
          "ms-1",
          "sec-exact",
          "tie-2",
          "ms-2",
          "missing-2",
        ],
        pinnedAtByKey: {
          "tie-1": "2026-03-01T12:00:00.000Z",
          "ms-1": "2026-03-01T12:00:00.1Z",
          "sec-exact": "2026-03-01T12:00:00Z",
          "tie-2": "2026-03-01T12:00:00.000Z",
          "ms-2": "2026-03-01T12:00:00.10Z",
        },
      },
      pinnedWorkspaceOrder: [],
    };

    const actual = splitPinnedSidebarGroups(input);
    const expected = baselineSplitPinnedSidebarGroups(input);
    expect(actual).toEqual(expected);
  });

  it("falls back to locale-aware collation for non-ISO and non-ASCII timestamps identically to baseline", () => {
    const projects = [
      project("p1", [
        placement("w-lower"),
        placement("w-upper"),
        placement("w-accent"),
        placement("w-offset"),
        placement("w-iso"),
        placement("w-tie-a"),
        placement("w-tie-b"),
      ]),
    ];
    const input = {
      projects,
      unownedWorkspaces: [],
      keys: {
        pinnedWorkspaceKeys: [
          "w-lower",
          "w-upper",
          "w-accent",
          "w-offset",
          "w-iso",
          "w-tie-a",
          "w-tie-b",
        ],
        pinnedAtByKey: {
          "w-lower": "alpha",
          "w-upper": "Beta",
          "w-accent": "éclair",
          "w-offset": "2026-03-01T12:00:00+02:00",
          "w-iso": "2026-03-01T12:00:00Z",
          "w-tie-a": "Beta",
          "w-tie-b": "Beta",
        },
      },
      pinnedWorkspaceOrder: ["w-iso", "w-lower"],
    };

    const actual = splitPinnedSidebarGroups(input);
    const expected = baselineSplitPinnedSidebarGroups(input);
    expect(actual).toEqual(expected);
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

  it("matches baseline across multi-project datasets with orphan pinned keys", () => {
    const projects: SidebarProjectEntry[] = [];
    const pinnedWorkspaceKeys: string[] = ["orphan-key"];
    const pinnedAtByKey: Record<string, string> = {
      "orphan-key": "2026-05-01T00:00:00Z",
    };

    for (let p = 0; p < 20; p += 1) {
      const workspaces: SidebarWorkspacePlacement[] = [];
      for (let w = 0; w < 15; w += 1) {
        const key = `p${p}:w${w}`;
        workspaces.push(placement(key, `host-${(p + w) % 3}`));
        if (p % 3 === 1 && w % 4 === 0) {
          pinnedWorkspaceKeys.push(key);
          pinnedAtByKey[key] =
            `2026-01-${String((p % 28) + 1).padStart(2, "0")}T${String(w).padStart(2, "0")}:00:00.000Z`;
        }
      }
      projects.push(project(`p${p}`, workspaces));
    }

    const input = {
      projects,
      unownedWorkspaces: [],
      keys: { pinnedWorkspaceKeys, pinnedAtByKey },
      pinnedWorkspaceOrder: ["p4:w0", "p1:w4", "p7:w8"],
    };

    const actual = splitPinnedSidebarGroups(input);
    const expected = baselineSplitPinnedSidebarGroups(input);
    expect(actual).toEqual(expected);

    for (let index = 0; index < projects.length; index += 1) {
      if (index % 3 !== 1) {
        expect(actual.unpinnedProjects[index]).toBe(projects[index]);
      } else {
        expect(actual.unpinnedProjects[index]).not.toBe(projects[index]);
      }
    }
  });
});

function baselineCollectSidebarPinServerIds(projects: readonly SidebarProjectEntry[]): string[] {
  return Array.from(
    new Set(projects.flatMap((entry) => entry.workspaces.map((workspace) => workspace.serverId))),
  );
}

describe("collectSidebarPinServerIds", () => {
  it("returns an empty array when there are no projects or workspaces", () => {
    expect(collectSidebarPinServerIds([])).toEqual([]);
    expect(collectSidebarPinServerIds([project("p1", []), project("p2", [])])).toEqual([]);
  });

  it("deduplicates serverIds while preserving exact first-seen order", () => {
    const projects = [
      project("p1", [placement("w1", "s2"), placement("w2", "s2"), placement("w3", "s1")]),
      project("p2", []),
      project("p3", [
        placement("w4", "s1"),
        placement("w5", "s3"),
        placement("w6", "s2"),
        placement("w7", ""),
        placement("w8", ""),
      ]),
    ];

    const expected = baselineCollectSidebarPinServerIds(projects);
    expect(collectSidebarPinServerIds(projects)).toEqual(expected);
    expect(collectSidebarPinServerIds(projects)).toEqual(["s2", "s1", "s3", ""]);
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
