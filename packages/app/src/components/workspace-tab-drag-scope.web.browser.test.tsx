import React, { act } from "react";
import { useDraggable } from "@dnd-kit/core";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearResidentBrowserWebviewsForTests,
  presentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import { WorkspaceTabDragScope } from "./workspace-tab-drag-scope.web";
import { workspaceRef } from "@/workspace/ref";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TAB_DRAG_DATA = { kind: "workspace-tab", paneId: "pane-a", tabId: "tab-a" };
const NO_TABS: never[] = [];
function noop() {}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function DraggableTab() {
  const { setNodeRef, listeners } = useDraggable({ id: "tab-a", data: TAB_DRAG_DATA });
  return (
    <button ref={setNodeRef} type="button" data-testid="tab" {...listeners}>
      Tab
    </button>
  );
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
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
      </WorkspaceTabDragScope>,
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

function pointer(target: EventTarget, type: string, x: number) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, clientX: x, clientY: 5 }),
    );
  });
}

function startDrag() {
  const tab = container?.querySelector('[data-testid="tab"]');
  if (!tab) throw new Error("Expected a draggable tab");
  pointer(tab, "pointerdown", 5);
  pointer(document, "pointermove", 40);
}

describe("workspace tab drag over browser surfaces", () => {
  it("keeps the pointer until the tab is dropped", () => {
    const surface = presentBrowser();

    startDrag();
    expect(surface.style.pointerEvents).toBe("none");

    pointer(document, "pointerup", 40);
    expect(surface.style.pointerEvents).toBe("auto");
  });

  it("gives the pointer back when the drag is cancelled", () => {
    const surface = presentBrowser();

    startDrag();
    expect(surface.style.pointerEvents).toBe("none");
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true }));
    });

    expect(surface.style.pointerEvents).toBe("auto");
  });

  it("gives the pointer back when the workspace unmounts mid-drag", () => {
    const surface = presentBrowser();

    startDrag();
    expect(surface.style.pointerEvents).toBe("none");
    act(() => root?.render(null));

    expect(surface.style.pointerEvents).toBe("auto");
  });
});
