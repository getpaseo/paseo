import { expect, it } from "vitest";
import {
  closeTabInLayout,
  normalizeLayout,
  restoreWorkspaceLayout,
  type SplitNode,
} from "./workspace-layout-actions";

function emptyPane(id: string, hidden = false): SplitNode {
  return { kind: "pane", pane: { id, hidden, tabIds: [], focusedTabId: null } };
}

it("restores parked focus to the first visible workspace pane past Explorer and a hidden pane", () => {
  const root: SplitNode = {
    kind: "group",
    group: {
      id: "row",
      direction: "horizontal",
      children: [
        emptyPane("explorer"),
        emptyPane("hidden", true),
        emptyPane("first"),
        emptyPane("second"),
      ],
      sizes: [1, 1, 1, 1],
    },
  };
  expect(restoreWorkspaceLayout({ root, focusedPaneId: null }, "explorer").focusedPaneId).toBe(
    "first",
  );
});

it("repairs saved split ratios that underflow to zero during restore", () => {
  const root: SplitNode = {
    kind: "group",
    group: {
      id: "row",
      direction: "horizontal",
      children: [emptyPane("left"), emptyPane("right")],
      sizes: [Number.MIN_VALUE, 2],
    },
  };
  expect(normalizeLayout({ root, focusedPaneId: "left" }).root).toMatchObject({
    group: { sizes: [0.5, 0.5] },
  });
  expect(restoreWorkspaceLayout({ root, focusedPaneId: "left" }, null).root).toMatchObject({
    group: { sizes: [0.5, 0.5] },
  });
});

function pane(id: string, tabIds: string[], onRead?: () => void): SplitNode {
  const tabs = tabIds.map((tabId) => ({
    get tabId() {
      onRead?.();
      return tabId;
    },
    target: { kind: "file", path: tabId },
    createdAt: 1,
  }));
  tabIds.forEach((value, index) =>
    Object.defineProperty(tabIds, index, {
      get() {
        onRead?.();
        return value;
      },
    }),
  );
  const snapshot = { id, tabIds, tabs, focusedTabId: tabIds[0] };
  return { kind: "pane", pane: snapshot };
}

function twoPanes(left: SplitNode, right: SplitNode): SplitNode {
  return {
    kind: "group",
    group: {
      id: "root",
      direction: "horizontal",
      children: [left, right],
      sizes: [0.5, 0.5],
    },
  };
}

it("validates surviving links in one pass, keeping cross-pane parents and dropping missing ones", () => {
  let reads = 0;
  const root = twoPanes(
    pane("main", ["child", "orphan", "closing"]),
    pane("right", ["other", "parent"], () => reads++),
  );
  reads = 0;
  const close = (parentTabIdByTabId?: Record<string, string>) =>
    closeTabInLayout({
      layout: { root, focusedPaneId: "main", parentTabIdByTabId },
      tabId: "closing",
      explorerSidebarPaneId: null,
    });
  close();
  expect(reads).toBe(0);
  expect(close({ child: "orphan" })?.parentTabIdByTabId).toEqual({ child: "orphan" });
  expect(reads).toBe(0);
  expect(close({ child: "parent", orphan: "missing" })?.parentTabIdByTabId).toEqual({
    child: "parent",
  });
  expect(reads).toBeLessThanOrEqual(2);
});
