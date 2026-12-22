import { describe, expect, it } from "vitest";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  createWorkspaceTabDragSession,
  type WorkspaceTabDragContextInput,
  type WorkspaceTabDropRects,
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
  const session = createWorkspaceTabDragSession(() => context);
  /** One hover and a release in the same turn, as a drop with no render in between. */
  function dragAndDrop(input: { active: unknown; over: unknown; rects: WorkspaceTabDropRects }) {
    session.start(input.active);
    session.hover(input.over, input.rects);
    const { dropPreview, tabDropPreview } = session.getSnapshot();
    session.release(input.over);
    return { pane: dropPreview, tab: tabDropPreview };
  }
  return { calls, session, dragAndDrop };
}

const tabA = { kind: "workspace-tab", paneId: "left", tabId: "a" };
const rightPane = { kind: "split-pane-drop", paneId: "right" };
const IDLE = { activeDragTabId: null, dropPreview: null, tabDropPreview: null };
const rightEdge = { activeRect: pointer(1190, 300), overRect: PANE_RECT };
const middle = { activeRect: pointer(900, 300), overRect: PANE_RECT };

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

  it("drops on the last position hovered", () => {
    const { calls, session } = createDrag();

    session.start(tabA);
    session.hover(rightPane, middle);
    session.hover(rightPane, rightEdge);
    session.release(rightPane);

    expect(calls).toEqual([{ split: { tabId: "a", targetPaneId: "right", position: "right" } }]);
    expect(session.getSnapshot()).toEqual(IDLE);
  });

  it("drops where it is released when the release says where that is", () => {
    const { calls, session } = createDrag();

    session.start(tabA);
    session.hover(rightPane, middle);
    session.release(rightPane, rightEdge);

    expect(calls).toEqual([{ split: { tabId: "a", targetPaneId: "right", position: "right" } }]);
  });

  it("leaves the layout alone when the drag is cancelled, even for a release that follows", () => {
    const { calls, session } = createDrag();

    session.start(tabA);
    session.hover(rightPane, rightEdge);
    session.cancel();
    session.release(rightPane, rightEdge);

    expect(session.getSnapshot()).toEqual(IDLE);
    expect(calls).toEqual([]);
  });

  it("drops a dragged tab once", () => {
    const { calls, session } = createDrag();

    session.start(tabA);
    session.release(rightPane, middle);
    session.release(rightPane, middle);

    expect(calls).toEqual([{ move: "a", to: "right" }]);
  });

  it("ignores a drag or a target that lacks the ids it needs", () => {
    const { calls, session } = createDrag();
    const tabWithoutId = { kind: "workspace-tab", paneId: "left" };

    session.start(tabWithoutId);
    expect(session.getSnapshot()).toEqual(IDLE);
    session.release(rightPane, middle);

    for (const target of [{ kind: "split-pane-drop" }, { kind: "workspace-tab", tabId: "d" }]) {
      session.start(tabA);
      session.hover(target, rightEdge);
      expect(session.getSnapshot()).toEqual({ ...IDLE, activeDragTabId: "a" });
      session.release(target, rightEdge);
    }

    expect(calls).toEqual([]);
  });
});
