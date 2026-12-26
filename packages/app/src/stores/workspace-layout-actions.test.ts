import { expect, it } from "vitest";
import {
  normalizeLayout,
  restoreWorkspaceLayout,
  type SplitNode,
} from "./workspace-layout-actions";

function pane(id: string, hidden = false): SplitNode {
  return { kind: "pane", pane: { id, hidden, tabIds: [], focusedTabId: null } };
}

it("restores parked focus to the first visible workspace pane past Explorer and a hidden pane", () => {
  const root: SplitNode = {
    kind: "group",
    group: {
      id: "row",
      direction: "horizontal",
      children: [pane("explorer"), pane("hidden", true), pane("first"), pane("second")],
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
      children: [pane("left"), pane("right")],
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
