import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearResidentBrowserWebviewsForTests,
  presentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import { Draggable, DragProvider } from "@/dnd";
import { workspaceRef } from "@/workspace/ref";
import { WorkspaceTabDragScope } from "./workspace-tab-drag-scope";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TAB_PAYLOAD = { kind: "workspace-tab" as const, paneId: "pane-a", tabId: "tab-a" };
const NO_TABS: never[] = [];
function noop() {}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function DraggableTab() {
  return (
    <Draggable id="tab-a" payload={TAB_PAYLOAD} testID="tab">
      <Text>Tab</Text>
    </Draggable>
  );
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <DragProvider>
        <WorkspaceTabDragScope
          layout={null}
          explorerSidebarPaneId={null}
          allowCrossPane
          workspace={workspaceRef("server-a", "workspace-a")}
          uiTabs={NO_TABS}
          onMoveTabToPane={noop}
          onReorderTabsInPane={noop}
          onSplitPane={noop}
        >
          <DraggableTab />
        </WorkspaceTabDragScope>
      </DragProvider>,
    );
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  clearResidentBrowserWebviewsForTests();
});

function presentBrowser(): HTMLElement {
  const anchor = document.createElement("div");
  Object.assign(anchor.style, {
    position: "fixed",
    left: "0",
    top: "100px",
    width: "400px",
    height: "300px",
  });
  document.body.appendChild(anchor);
  const webview = document.createElement("div");
  presentBrowserWebview("browser-a", webview, anchor, anchor, { mode: "responsive" });
  anchor.remove();
  if (!webview.parentElement) throw new Error("Expected a browser surface");
  return webview.parentElement;
}

function pointer(target: EventTarget, type: string, x: number, pointerId = 1) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId,
        pointerType: "mouse",
        button: 0,
        clientX: x,
        clientY: 5,
      }),
    );
  });
}

function startDrag(pointerId = 1) {
  const tab = container?.querySelector('[data-testid="tab"]');
  if (!tab) throw new Error("Expected a draggable tab");
  pointer(tab, "pointerdown", 5, pointerId);
  pointer(window, "pointermove", 40, pointerId);
}

describe("workspace tab drag over browser surfaces", () => {
  it("keeps the pointer until the tab is dropped", () => {
    const surface = presentBrowser();

    startDrag(1);
    expect(surface.style.pointerEvents).toBe("none");

    pointer(window, "pointerup", 40, 1);
    expect(surface.style.pointerEvents).toBe("auto");
  });

  it("gives the pointer back when the drag is cancelled", () => {
    const surface = presentBrowser();

    startDrag(2);
    expect(surface.style.pointerEvents).toBe("none");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(surface.style.pointerEvents).toBe("auto");
  });

  it("gives the pointer back when the workspace unmounts mid-drag", () => {
    const surface = presentBrowser();

    startDrag(3);
    expect(surface.style.pointerEvents).toBe("none");
    act(() => root?.render(null));

    expect(surface.style.pointerEvents).toBe("auto");
  });
});
