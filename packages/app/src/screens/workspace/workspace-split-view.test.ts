import { describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  clampWorkspaceSplitFraction,
  followActiveWorkspace,
  openWorkspaceBeside,
  removeWorkspaceFromSplit,
  resolveWorkspaceSplitView,
  WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION,
  WORKSPACE_SPLIT_MIN_FRACTION,
  type WorkspaceSplit,
} from "@/screens/workspace/workspace-split-view";

function workspace(workspaceId: string, serverId = "server"): ActiveWorkspaceSelection {
  return { serverId, workspaceId };
}

function split(left: string, right: string, leftFraction = 0.5): WorkspaceSplit {
  return { left: workspace(left), right: workspace(right), leftFraction };
}

describe("openWorkspaceBeside", () => {
  it("opens the target on the right of the active workspace", () => {
    expect(
      openWorkspaceBeside({ split: null, active: workspace("a"), target: workspace("b") }),
    ).toEqual(split("a", "b", WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION));
  });

  it("opens a workspace from another host beside the active one", () => {
    expect(
      openWorkspaceBeside({
        split: null,
        active: workspace("a"),
        target: workspace("b", "other-host"),
      }),
    ).toEqual({
      left: workspace("a"),
      right: workspace("b", "other-host"),
      leftFraction: WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION,
    });
  });

  it("keeps the active side and replaces the other one", () => {
    expect(
      openWorkspaceBeside({
        split: split("a", "b", 0.3),
        active: workspace("b"),
        target: workspace("c"),
      }),
    ).toEqual(split("c", "b", 0.3));
    expect(
      openWorkspaceBeside({
        split: split("a", "b", 0.3),
        active: workspace("a"),
        target: workspace("c"),
      }),
    ).toEqual(split("a", "c", 0.3));
  });

  it("does nothing without an active workspace or when the target is active", () => {
    const current = split("a", "b");
    expect(openWorkspaceBeside({ split: current, active: null, target: workspace("c") })).toBe(
      current,
    );
    expect(
      openWorkspaceBeside({ split: current, active: workspace("a"), target: workspace("a") }),
    ).toBe(current);
  });

  it("starts a new split when the active workspace is outside the saved one", () => {
    expect(
      openWorkspaceBeside({
        split: split("a", "b", 0.7),
        active: workspace("x"),
        target: workspace("y"),
      }),
    ).toEqual(split("x", "y", 0.7));
  });
});

describe("followActiveWorkspace", () => {
  it("keeps the split when moving between its sides", () => {
    const current = split("a", "b");
    expect(
      followActiveWorkspace({ split: current, previous: workspace("a"), next: workspace("b") }),
    ).toBe(current);
  });

  it("replaces the focused side when navigating to a third workspace", () => {
    expect(
      followActiveWorkspace({
        split: split("a", "b"),
        previous: workspace("b"),
        next: workspace("c"),
      }),
    ).toEqual(split("a", "c"));
    expect(
      followActiveWorkspace({
        split: split("a", "b"),
        previous: workspace("a"),
        next: workspace("c"),
      }),
    ).toEqual(split("c", "b"));
  });

  it("keeps the saved split when returning from a screen outside the workspace", () => {
    const current = split("a", "b");
    expect(followActiveWorkspace({ split: current, previous: null, next: workspace("c") })).toBe(
      current,
    );
    expect(followActiveWorkspace({ split: current, previous: workspace("a"), next: null })).toBe(
      current,
    );
  });
});

describe("removeWorkspaceFromSplit", () => {
  it("closes the split when either side is removed", () => {
    expect(removeWorkspaceFromSplit(split("a", "b"), workspace("b"))).toBeNull();
    const current = split("a", "b");
    expect(removeWorkspaceFromSplit(current, workspace("c"))).toBe(current);
  });
});

describe("resolveWorkspaceSplitView", () => {
  it("shows the split only when the active workspace is one of its sides", () => {
    expect(
      resolveWorkspaceSplitView({ split: split("a", "b"), active: workspace("b"), enabled: true }),
    ).toEqual({
      left: workspace("a"),
      right: workspace("b"),
      leftFraction: 0.5,
      focusedSide: "right",
    });
    expect(
      resolveWorkspaceSplitView({ split: split("a", "b"), active: workspace("c"), enabled: true }),
    ).toBeNull();
  });

  it("shows the active workspace alone in layouts that cannot split panes", () => {
    expect(
      resolveWorkspaceSplitView({ split: split("a", "b"), active: workspace("a"), enabled: false }),
    ).toBeNull();
  });
});

describe("clampWorkspaceSplitFraction", () => {
  it("keeps both sides usable", () => {
    expect(clampWorkspaceSplitFraction(0)).toBe(WORKSPACE_SPLIT_MIN_FRACTION);
    expect(clampWorkspaceSplitFraction(1)).toBe(1 - WORKSPACE_SPLIT_MIN_FRACTION);
    expect(clampWorkspaceSplitFraction(Number.NaN)).toBe(WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION);
    expect(clampWorkspaceSplitFraction(0.4)).toBe(0.4);
  });
});
