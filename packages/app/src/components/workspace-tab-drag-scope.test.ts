import { describe, expect, it } from "vitest";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";
import { workspaceRef } from "@/workspace/ref";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  applyWorkspaceSplitPaneDrop,
  applyWorkspaceTabStripDrop,
  canAcceptWorkspaceTabDrop,
  type WorkspaceTabDragScopeInput,
} from "./workspace-tab-drag-scope";

function fileTab(tabId: string): WorkspaceTab {
  return { tabId, target: { kind: "file", path: `${tabId}.ts` }, createdAt: 0 };
}

const LAYOUT: WorkspaceLayout = {
  focusedPaneId: "left",
  root: {
    kind: "group",
    group: {
      id: "group",
      direction: "horizontal",
      sizes: [0.5, 0.5],
      children: [
        { kind: "pane", pane: { id: "left", tabIds: ["a", "b", "c"], focusedTabId: "a" } },
        { kind: "pane", pane: { id: "right", tabIds: ["d"], focusedTabId: "d" } },
      ],
    },
  },
};

function createScope(overrides: Partial<WorkspaceTabDragScopeInput> = {}) {
  const calls: unknown[] = [];
  const context: WorkspaceTabDragScopeInput = {
    layout: LAYOUT,
    explorerSidebarPaneId: null,
    allowCrossPane: true,
    workspace: workspaceRef("server", "ws-1"),
    uiTabs: ["a", "b", "c", "d"].map(fileTab),
    onMoveTabToPane: (tabId, paneId) => calls.push({ move: tabId, to: paneId }),
    onReorderTabsInPane: ({ paneId, tabIds, movedTabId }) =>
      calls.push({ reorder: paneId, tabIds, movedTabId }),
    onSplitPane: (input) => calls.push({ split: input }),
    ...overrides,
  };
  return { calls, context };
}

const tabA = { kind: "workspace-tab" as const, paneId: "left", tabId: "a" };

describe("workspace tab drag scope policy and actions", () => {
  it("splits the pane when the tab is dropped on a split edge", () => {
    const { calls, context } = createScope();

    applyWorkspaceSplitPaneDrop(context, tabA, "right", "right");

    expect(calls).toEqual([{ split: { tabId: "a", targetPaneId: "right", position: "right" } }]);
  });

  it("moves the tab when dropped in the center of another pane, and ignores same-pane center drop", () => {
    const { calls, context } = createScope();

    applyWorkspaceSplitPaneDrop(context, tabA, "right", "center");
    applyWorkspaceSplitPaneDrop(context, tabA, "left", "center");

    expect(calls).toEqual([{ move: "a", to: "right" }]);
  });

  it("inserts a tab from another pane at the exact insertion index in the target tab strip", () => {
    const { calls, context } = createScope();

    applyWorkspaceTabStripDrop(context, tabA, "right", 0);

    expect(calls).toEqual([
      { move: "a", to: "right" },
      { reorder: "right", movedTabId: "a", tabIds: ["a", "d"] },
    ]);
  });

  it("rejects cross-pane tab-strip and split-pane drops when allowCrossPane is false", () => {
    const { calls, context } = createScope({ allowCrossPane: false });

    expect(canAcceptWorkspaceTabDrop(context, tabA, "left", "tab-strip")).toBe(true);
    expect(canAcceptWorkspaceTabDrop(context, tabA, "right", "tab-strip")).toBe(false);
    expect(canAcceptWorkspaceTabDrop(context, tabA, "right", "split-pane")).toBe(false);

    applyWorkspaceTabStripDrop(context, tabA, "right", 0);
    applyWorkspaceSplitPaneDrop(context, tabA, "right", "right");

    expect(calls).toEqual([]);
  });

  it("rejects drops for unknown tabs", () => {
    const { calls, context } = createScope();
    const missing = { kind: "workspace-tab" as const, paneId: "left", tabId: "missing" };

    expect(canAcceptWorkspaceTabDrop(context, missing, "right", "split-pane")).toBe(false);
    applyWorkspaceSplitPaneDrop(context, missing, "right", "right");
    expect(calls).toEqual([]);
  });
});
