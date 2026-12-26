import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Draggable, DragProvider } from "@/dnd";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";
import { workspaceRef } from "@/workspace/ref";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { SplitDropZone } from "./split-drop-zone";
import { WorkspaceTabDragScope } from "./workspace-tab-drag-scope";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TAB_PAYLOAD = { kind: "workspace-tab" as const, paneId: "pane-a", tabId: "tab-a" };
const UI_TABS: WorkspaceTab[] = [
  { tabId: "tab-a", target: { kind: "file", path: "a.ts" }, createdAt: 0 },
];
const LAYOUT: WorkspaceLayout = {
  focusedPaneId: "pane-a",
  root: {
    kind: "pane",
    pane: { id: "pane-a", tabIds: ["tab-a"], focusedTabId: "tab-a" },
  },
};

const DRAG_SOURCE_STYLE = { position: "fixed" as never, left: 0, top: 0 };
const PANE_HOST_STYLE = {
  position: "fixed" as never,
  left: 100,
  top: 50,
  width: 400,
  height: 300,
};

let root: Root | null = null;
let stage: HTMLDivElement | null = null;
let paneEl: HTMLElement | null = null;

function pointer(target: EventTarget, type: string, x: number, y: number, pointerId = 1) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId,
        pointerType: "mouse",
        button: 0,
        clientX: x,
        clientY: y,
      }),
    );
  });
}

beforeEach(() => {
  stage = document.createElement("div");
  document.body.appendChild(stage);
  root = createRoot(stage);
});

afterEach(() => {
  act(() => root?.unmount());
  stage?.remove();
  root = null;
  stage = null;
  paneEl = null;
});

function highlight(): HTMLElement | null {
  return document.querySelector('[data-testid="split-drop-preview"]');
}

function highlightBounds() {
  const bounds = highlight()?.getBoundingClientRect();
  if (!bounds) return null;
  const { left, top, width, height } = bounds;
  return { left, top, width, height };
}

describe("split drop highlight", () => {
  it("paints in the overlay root, tracks edges and pane resize, clears on leave/Escape, and splits on drop", async () => {
    const onSplitPane = vi.fn();
    const onMoveTabToPane = vi.fn();

    act(() => {
      root?.render(
        <DragProvider>
          <WorkspaceTabDragScope
            layout={LAYOUT}
            explorerSidebarPaneId={null}
            allowCrossPane
            workspace={workspaceRef("server-a", "workspace-a")}
            uiTabs={UI_TABS}
            onMoveTabToPane={onMoveTabToPane}
            onReorderTabsInPane={vi.fn()}
            onSplitPane={onSplitPane}
          >
            <View style={DRAG_SOURCE_STYLE}>
              <Draggable id="drag-tab-a" payload={TAB_PAYLOAD} testID="drag-tab-a">
                <Text>Tab A</Text>
              </Draggable>
            </View>
            <View testID="pane-host" style={PANE_HOST_STYLE}>
              <SplitDropZone paneId="pane-a" />
            </View>
          </WorkspaceTabDragScope>
        </DragProvider>,
      );
    });

    const dragTab = document.querySelector('[data-testid="drag-tab-a"]');
    paneEl = document.querySelector('[data-testid="pane-host"]');
    if (!dragTab || !(paneEl instanceof HTMLElement)) {
      throw new Error("Expected drag source and pane host");
    }

    // Start dragging and hover the right edge of pane-a (x=490, y=200 -> local x=390 in 400px pane).
    pointer(dragTab, "pointerdown", 10, 10, 1);
    pointer(window, "pointermove", 20, 10, 1);
    pointer(window, "pointermove", 490, 200, 1);

    expect(highlight()?.closest("#overlay-root")).not.toBeNull();
    await vi.waitFor(() =>
      expect(highlightBounds()).toEqual({ left: 300, top: 50, width: 200, height: 300 }),
    );

    // Move to the bottom edge (x=300, y=340 -> local y=290 in 300px pane).
    pointer(window, "pointermove", 300, 340, 1);
    expect(highlightBounds()).toEqual({ left: 100, top: 200, width: 400, height: 150 });

    // Move to the left edge and resize the pane under the pointer.
    pointer(window, "pointermove", 110, 200, 1);
    await vi.waitFor(() =>
      expect(highlightBounds()).toEqual({ left: 100, top: 50, width: 200, height: 300 }),
    );
    act(() => {
      if (paneEl) paneEl.style.width = "600px";
    });
    await vi.waitFor(() => expect(highlightBounds()?.width).toBe(300));

    // Leaving the pane clears the highlight cleanly.
    pointer(window, "pointermove", 10, 10, 1);
    expect(highlight()).toBeNull();

    // Re-enter right edge and drop -> triggers split!
    pointer(window, "pointermove", 490, 200, 1);
    expect(highlight()).not.toBeNull();
    pointer(window, "pointerup", 490, 200, 1);
    expect(highlight()).toBeNull();
    expect(onSplitPane).toHaveBeenCalledWith({
      tabId: "tab-a",
      targetPaneId: "pane-a",
      position: "right",
    });

    // Escape mid-hover cancels cleanly without splitting or moving.
    pointer(dragTab, "pointerdown", 10, 10, 2);
    pointer(window, "pointermove", 20, 10, 2);
    pointer(window, "pointermove", 110, 200, 2);
    expect(highlight()).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(highlight()).toBeNull();
    expect(onSplitPane).toHaveBeenCalledTimes(1);
    expect(onMoveTabToPane).not.toHaveBeenCalled();
  });
});
