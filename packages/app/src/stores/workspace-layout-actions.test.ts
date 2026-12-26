import { expect, it } from "vitest";
import { closeTabInLayout, type SplitNode } from "./workspace-layout-actions";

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
