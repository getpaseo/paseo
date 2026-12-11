import { describe, expect, it } from "vitest";
import {
  hasMultipleVisiblePanes,
  resolveEffectiveMaximizedPaneId,
  resolveSplitContainerRoot,
  splitNodeContainsPane,
} from "@/components/split-container-focus";
import type { SplitNode } from "@/stores/workspace-layout-store";

const pane = (id: string): SplitNode => ({
  kind: "pane",
  pane: { id, tabIds: [], focusedTabId: null },
});
const hiddenPane = (id: string): SplitNode => ({
  kind: "pane",
  pane: { id, tabIds: [], focusedTabId: null, hidden: true },
});
const root: SplitNode = {
  kind: "group",
  group: {
    id: "root",
    direction: "horizontal",
    children: [pane("left"), pane("right")],
    sizes: [0.5, 0.5],
  },
};

describe("split focus root", () => {
  it("renders only the valid focused pane in focus mode", () => {
    expect(
      resolveSplitContainerRoot({ root, focusedPaneId: "right", focusModeEnabled: true }),
    ).toEqual({ root: pane("right"), usesFallbackStrip: false });
  });

  it("keeps the full tree and reserves the boundary strip when focus is missing", () => {
    expect(
      resolveSplitContainerRoot({ root, focusedPaneId: "missing", focusModeEnabled: true }),
    ).toEqual({ root, usesFallbackStrip: true });
  });

  it("keeps normal splits unclaimed", () => {
    expect(
      resolveSplitContainerRoot({ root, focusedPaneId: "right", focusModeEnabled: false }),
    ).toEqual({ root, usesFallbackStrip: false });
  });

  it("finds the maximized pane without replacing the rendered split tree", () => {
    expect(splitNodeContainsPane(root, "right")).toBe(true);
    expect(splitNodeContainsPane(root, "missing")).toBe(false);
    expect(
      resolveSplitContainerRoot({ root, focusedPaneId: "left", focusModeEnabled: false }),
    ).toEqual({ root, usesFallbackStrip: false });
  });

  it("isolates the focused pane on compact layouts without reserving a focus fallback strip", () => {
    expect(
      resolveSplitContainerRoot({
        root,
        focusedPaneId: "right",
        focusModeEnabled: false,
        compact: true,
      }),
    ).toEqual({ root: pane("right"), usesFallbackStrip: false });
    expect(
      resolveSplitContainerRoot({
        root,
        focusedPaneId: "missing",
        focusModeEnabled: false,
        compact: true,
      }),
    ).toEqual({ root, usesFallbackStrip: false });
  });

  it("offers pane maximize only when another pane is visible", () => {
    expect(hasMultipleVisiblePanes(root)).toBe(true);
    expect(hasMultipleVisiblePanes(pane("left"))).toBe(false);
    expect(
      hasMultipleVisiblePanes({
        ...root,
        group: { ...root.group, children: [pane("left"), hiddenPane("right")] },
      }),
    ).toBe(false);
  });

  it("ignores maximized pane while compact or in focus mode so focused pane stays visible", () => {
    expect(
      resolveEffectiveMaximizedPaneId({
        maximizedPaneId: "left",
        focusModeEnabled: false,
        compact: true,
      }),
    ).toBeNull();
    expect(
      resolveEffectiveMaximizedPaneId({
        maximizedPaneId: "left",
        focusModeEnabled: true,
        compact: false,
      }),
    ).toBeNull();
    expect(
      resolveEffectiveMaximizedPaneId({
        maximizedPaneId: "left",
        focusModeEnabled: false,
        compact: false,
      }),
    ).toBe("left");
  });
});
