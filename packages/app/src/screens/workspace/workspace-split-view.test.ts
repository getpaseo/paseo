import { describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  followActiveWorkspace,
  normalizeWorkspaceSplitSizes,
  openWorkspaceInSplit,
  placeWorkspaceInSplit,
  removeWorkspaceFromSplit,
  resolveWorkspaceSplitDropTarget,
  resolveWorkspaceSplitView,
  WORKSPACE_SPLIT_MAX_SIDES,
  WORKSPACE_SPLIT_MIN_SIZE,
  type WorkspaceSplit,
} from "@/screens/workspace/workspace-split-view";

function workspace(workspaceId: string, serverId = "server"): ActiveWorkspaceSelection {
  return { serverId, workspaceId };
}

function split(workspaceIds: string[], sizes?: number[]): WorkspaceSplit {
  return {
    workspaces: workspaceIds.map((id) => workspace(id)),
    sizes: sizes ?? workspaceIds.map(() => 1 / workspaceIds.length),
  };
}

/** Workspace ids "w0".."wN" for a split at the limit. */
function fullSplitIds(): string[] {
  return Array.from({ length: WORKSPACE_SPLIT_MAX_SIDES }, (_, index) => `w${index}`);
}

function ids(value: WorkspaceSplit | null): string[] | null {
  return value ? value.workspaces.map((selection) => selection.workspaceId) : null;
}

describe("openWorkspaceInSplit", () => {
  it("opens the target to the right of the active workspace", () => {
    expect(
      openWorkspaceInSplit({ split: null, active: workspace("a"), target: workspace("b") }),
    ).toEqual(split(["a", "b"]));
  });

  it("opens a workspace from another host beside the active one", () => {
    expect(
      openWorkspaceInSplit({
        split: null,
        active: workspace("a"),
        target: workspace("b", "other-host"),
      })?.workspaces,
    ).toEqual([workspace("a"), workspace("b", "other-host")]);
  });

  it("adds a side next to the active one and keeps the others", () => {
    const result = openWorkspaceInSplit({
      split: split(["a", "b"], [0.3, 0.7]),
      active: workspace("a"),
      target: workspace("c"),
    });
    expect(ids(result)).toEqual(["a", "c", "b"]);
    expect(result?.sizes).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });

  it("keeps adding sides up to the deck's mounted-workspace limit", () => {
    expect(WORKSPACE_SPLIT_MAX_SIDES).toBe(10);
    const nine = split(fullSplitIds().slice(0, 9));
    expect(
      openWorkspaceInSplit({ split: nine, active: workspace("w8"), target: workspace("x") })
        ?.workspaces,
    ).toHaveLength(10);
  });

  it("replaces the side next to the active one when the split is full", () => {
    const fullIds = fullSplitIds();
    const full = split(fullIds);
    const afterMiddle = fullIds.slice();
    afterMiddle[2] = "x";
    expect(
      ids(openWorkspaceInSplit({ split: full, active: workspace("w1"), target: workspace("x") })),
    ).toEqual(afterMiddle);
    const beforeLast = fullIds.slice();
    beforeLast[fullIds.length - 2] = "x";
    expect(
      ids(
        openWorkspaceInSplit({
          split: full,
          active: workspace(fullIds[fullIds.length - 1] ?? ""),
          target: workspace("x"),
        }),
      ),
    ).toEqual(beforeLast);
  });

  it("does nothing without an active workspace, for the active one, or for a side already shown", () => {
    const current = split(["a", "b"]);
    expect(openWorkspaceInSplit({ split: current, active: null, target: workspace("c") })).toBe(
      current,
    );
    expect(
      openWorkspaceInSplit({ split: current, active: workspace("a"), target: workspace("a") }),
    ).toBe(current);
    expect(
      openWorkspaceInSplit({ split: current, active: workspace("a"), target: workspace("b") }),
    ).toBe(current);
  });

  it("starts a new split when the active workspace is outside the saved one", () => {
    expect(
      ids(
        openWorkspaceInSplit({
          split: split(["a", "b"]),
          active: workspace("x"),
          target: workspace("y"),
        }),
      ),
    ).toEqual(["x", "y"]);
  });
});

describe("placeWorkspaceInSplit", () => {
  it("starts a split on the chosen side of a single workspace", () => {
    expect(
      ids(
        placeWorkspaceInSplit({
          split: null,
          active: workspace("a"),
          target: workspace("b"),
          drop: { index: 0, position: "before" },
        }),
      ),
    ).toEqual(["b", "a"]);
    expect(
      ids(
        placeWorkspaceInSplit({
          split: null,
          active: workspace("a"),
          target: workspace("b"),
          drop: { index: 0, position: "after" },
        }),
      ),
    ).toEqual(["a", "b"]);
  });

  it("inserts a third workspace and keeps both existing sides", () => {
    expect(
      ids(
        placeWorkspaceInSplit({
          split: split(["a", "b"]),
          active: workspace("a"),
          target: workspace("c"),
          drop: { index: 1, position: "before" },
        }),
      ),
    ).toEqual(["a", "c", "b"]);
  });

  it("replaces a side when the split is full and keeps the widths", () => {
    const fullIds = fullSplitIds();
    const full = split(fullIds);
    const result = placeWorkspaceInSplit({
      split: full,
      active: workspace("w0"),
      target: workspace("x"),
      drop: { index: 2, position: "after" },
    });
    const expected = fullIds.slice();
    expected[2] = "x";
    expect(ids(result)).toEqual(expected);
    expect(result?.sizes).toEqual(full.sizes);
  });

  it("moves a workspace already in the split and keeps the widths", () => {
    const result = placeWorkspaceInSplit({
      split: split(["a", "b", "c"], [0.2, 0.3, 0.5]),
      active: workspace("a"),
      target: workspace("c"),
      drop: { index: 0, position: "before" },
    });
    expect(ids(result)).toEqual(["c", "a", "b"]);
    expect(result?.sizes).toEqual([0.2, 0.3, 0.5]);
  });

  it("swaps two sides when one is dropped over the other in a full split", () => {
    expect(
      ids(
        placeWorkspaceInSplit({
          split: split(["a", "b", "c", "d"]),
          active: workspace("a"),
          target: workspace("d"),
          drop: { index: 0, position: "replace" },
        }),
      ),
    ).toEqual(["d", "b", "c", "a"]);
  });

  it("keeps the split when a workspace is dropped where it already is", () => {
    const current = split(["a", "b", "c"]);
    expect(
      placeWorkspaceInSplit({
        split: current,
        active: workspace("a"),
        target: workspace("b"),
        drop: { index: 1, position: "after" },
      }),
    ).toBe(current);
    expect(
      placeWorkspaceInSplit({
        split: current,
        active: workspace("a"),
        target: workspace("b"),
        drop: { index: 2, position: "before" },
      }),
    ).toBe(current);
  });

  it("does nothing when the active workspace alone is dropped on itself", () => {
    expect(
      placeWorkspaceInSplit({
        split: null,
        active: workspace("a"),
        target: workspace("a"),
        drop: { index: 0, position: "after" },
      }),
    ).toBeNull();
  });
});

describe("followActiveWorkspace", () => {
  it("keeps the split when moving between its sides", () => {
    const current = split(["a", "b", "c"]);
    expect(
      followActiveWorkspace({ split: current, previous: workspace("a"), next: workspace("c") }),
    ).toBe(current);
  });

  it("replaces the focused side when navigating to a workspace outside the split", () => {
    expect(
      ids(
        followActiveWorkspace({
          split: split(["a", "b", "c"]),
          previous: workspace("b"),
          next: workspace("d"),
        }),
      ),
    ).toEqual(["a", "d", "c"]);
  });

  it("keeps the saved split when returning from a screen outside the workspace", () => {
    const current = split(["a", "b"]);
    expect(followActiveWorkspace({ split: current, previous: null, next: workspace("c") })).toBe(
      current,
    );
    expect(followActiveWorkspace({ split: current, previous: workspace("a"), next: null })).toBe(
      current,
    );
  });
});

describe("removeWorkspaceFromSplit", () => {
  it("removes one side and shares the width between the rest", () => {
    expect(removeWorkspaceFromSplit(split(["a", "b", "c"]), workspace("b"))).toEqual(
      split(["a", "c"]),
    );
  });

  it("closes the split when one workspace would remain", () => {
    expect(removeWorkspaceFromSplit(split(["a", "b"]), workspace("b"))).toBeNull();
    const current = split(["a", "b"]);
    expect(removeWorkspaceFromSplit(current, workspace("c"))).toBe(current);
  });
});

describe("resolveWorkspaceSplitView", () => {
  it("shows the split only when the active workspace is one of its sides", () => {
    expect(
      resolveWorkspaceSplitView({
        split: split(["a", "b", "c"]),
        active: workspace("c"),
        enabled: true,
      })?.focusedIndex,
    ).toBe(2);
    expect(
      resolveWorkspaceSplitView({
        split: split(["a", "b"]),
        active: workspace("c"),
        enabled: true,
      }),
    ).toBeNull();
  });

  it("shows the active workspace alone in layouts that cannot split panes", () => {
    expect(
      resolveWorkspaceSplitView({
        split: split(["a", "b"]),
        active: workspace("a"),
        enabled: false,
      }),
    ).toBeNull();
  });
});

describe("normalizeWorkspaceSplitSizes", () => {
  it("keeps every side usable and fills the deck", () => {
    const sizes = normalizeWorkspaceSplitSizes([0.01, 0.99], 2);
    expect(sizes[0]).toBeGreaterThanOrEqual(WORKSPACE_SPLIT_MIN_SIZE * 0.9);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeCloseTo(1);
    expect(normalizeWorkspaceSplitSizes([Number.NaN, 0.5], 2)).toEqual([0.5, 0.5]);
    expect(normalizeWorkspaceSplitSizes([0.5, 0.5], 3)).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });
});

describe("resolveWorkspaceSplitDropTarget", () => {
  it("inserts before or after the side under the pointer", () => {
    const sizes = [0.25, 0.5, 0.25];
    expect(resolveWorkspaceSplitDropTarget({ x: 0.1, sizes, canInsert: true })).toEqual({
      index: 0,
      position: "before",
    });
    expect(resolveWorkspaceSplitDropTarget({ x: 0.6, sizes, canInsert: true })).toEqual({
      index: 1,
      position: "after",
    });
    expect(resolveWorkspaceSplitDropTarget({ x: 1, sizes, canInsert: true })).toEqual({
      index: 2,
      position: "after",
    });
  });

  it("replaces the side under the pointer when nothing can be inserted", () => {
    expect(
      resolveWorkspaceSplitDropTarget({
        x: 0.6,
        sizes: [0.25, 0.25, 0.25, 0.25],
        canInsert: false,
      }),
    ).toEqual({ index: 2, position: "replace" });
  });
});
