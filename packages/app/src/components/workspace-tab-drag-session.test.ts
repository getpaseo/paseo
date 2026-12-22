import { describe, expect, it } from "vitest";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  applyWorkspaceTabDrop,
  previewWorkspaceTabDrop,
  type WorkspaceTabDragContextInput,
} from "./workspace-tab-drag-session";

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

const PANE_RECT = { left: 600, top: 100, width: 600, height: 400 };

/** A pointer is a drag rect with no size, so its center is the pointer itself. */
function pointer(left: number, top: number) {
  return { left, top, width: 0, height: 0 };
}

function createDrag(overrides: Partial<WorkspaceTabDragContextInput> = {}) {
  const calls: unknown[] = [];
  const context: WorkspaceTabDragContextInput = {
    layout: LAYOUT,
    explorerSidebarPaneId: null,
    allowCrossPane: true,
    workspace: { serverId: "server" },
    uiTabs: ["a", "b", "c", "d"].map(fileTab),
    onMoveTabToPane: (tabId, paneId) => calls.push({ move: tabId, to: paneId }),
    onReorderTabsInPane: (paneId, tabIds) => calls.push({ reorder: paneId, tabIds }),
    onSplitPane: (input) => calls.push({ split: input }),
    ...overrides,
  };
  function dragAndDrop(input: Parameters<typeof previewWorkspaceTabDrop>[1]) {
    const preview = previewWorkspaceTabDrop(context, input);
    applyWorkspaceTabDrop(context, { active: input.active, over: input.over, preview });
    return preview;
  }
  return { calls, dragAndDrop };
}

const tabA = { kind: "workspace-tab", paneId: "left", tabId: "a" };
const rightPane = { kind: "split-pane-drop", paneId: "right" };

describe("dragging a workspace tab", () => {
  it("splits the pane when the tab is dropped near its edge", () => {
    const { calls, dragAndDrop } = createDrag();

    const preview = dragAndDrop({
      active: tabA,
      over: rightPane,
      rects: { activeRect: pointer(1190, 300), overRect: PANE_RECT },
    });

    expect(preview.pane).toEqual({ paneId: "right", position: "right" });
    expect(calls).toEqual([{ split: { tabId: "a", targetPaneId: "right", position: "right" } }]);
  });

  it("moves the tab when it is dropped in the middle of another pane", () => {
    const { calls, dragAndDrop } = createDrag();

    dragAndDrop({
      active: tabA,
      over: rightPane,
      rects: { activeRect: pointer(900, 300), overRect: PANE_RECT },
    });

    expect(calls).toEqual([{ move: "a", to: "right" }]);
  });

  it("reorders tabs when dropped past the middle of a tab in the same pane", () => {
    const { calls, dragAndDrop } = createDrag();

    const preview = dragAndDrop({
      active: tabA,
      over: { kind: "workspace-tab", paneId: "left", tabId: "c" },
      rects: {
        activeRect: pointer(280, 20),
        overRect: { left: 200, top: 0, width: 100, height: 30 },
      },
    });

    expect(preview.tab).toEqual({ paneId: "left", insertionIndex: 2, indicatorIndex: 3 });
    expect(calls).toEqual([{ reorder: "left", tabIds: ["b", "c", "a"] }]);
  });

  it("inserts the tab where it is dropped in another pane's tab rail", () => {
    const { calls, dragAndDrop } = createDrag();

    dragAndDrop({
      active: tabA,
      over: { kind: "workspace-tab", paneId: "right", tabId: "d" },
      rects: {
        activeRect: pointer(610, 20),
        overRect: { left: 600, top: 0, width: 100, height: 30 },
      },
    });

    expect(calls).toEqual([
      { move: "a", to: "right" },
      { reorder: "right", tabIds: ["a", "d"] },
    ]);
  });

  it("keeps a tab in its pane where panes cannot be split", () => {
    const { calls, dragAndDrop } = createDrag({ allowCrossPane: false });

    const preview = dragAndDrop({
      active: tabA,
      over: rightPane,
      rects: { activeRect: pointer(1190, 300), overRect: PANE_RECT },
    });

    expect(preview).toEqual({ pane: null, tab: null });
    expect(calls).toEqual([]);
  });
});
