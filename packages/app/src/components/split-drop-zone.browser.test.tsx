import React, { act } from "react";
import { DndContext } from "@dnd-kit/core";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SplitDropZone, type SplitDropZoneHover } from "./split-drop-zone";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let pane: HTMLDivElement | null = null;

beforeEach(() => {
  pane = document.createElement("div");
  // Panes are flex columns, which lets the drop zone fill them.
  Object.assign(pane.style, {
    position: "fixed",
    left: "100px",
    top: "50px",
    width: "400px",
    height: "300px",
    display: "flex",
    flexDirection: "column",
  });
  document.body.appendChild(pane);
  root = createRoot(pane);
});

afterEach(() => {
  act(() => root?.unmount());
  pane?.remove();
  root = null;
  pane = null;
});

function renderDropZone(preview: SplitDropZoneHover | null) {
  act(() => {
    root?.render(
      <DndContext>
        <SplitDropZone paneId="pane-a" active preview={preview} />
      </DndContext>,
    );
  });
}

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
  it("paints in the overlay root, above browser surfaces, over the half it will split", async () => {
    renderDropZone({ paneId: "pane-a", position: "right" });

    expect(highlight()?.closest("#overlay-root")).not.toBeNull();
    await vi.waitFor(() =>
      expect(highlightBounds()).toEqual({ left: 300, top: 50, width: 200, height: 300 }),
    );

    renderDropZone({ paneId: "pane-a", position: "bottom" });
    expect(highlightBounds()).toEqual({ left: 100, top: 200, width: 400, height: 150 });
  });

  it("follows the pane when it resizes under the pointer", async () => {
    renderDropZone({ paneId: "pane-a", position: "left" });

    act(() => {
      if (pane) pane.style.width = "600px";
    });

    await vi.waitFor(() => expect(highlightBounds()?.width).toBe(300));
  });

  it("leaves nothing behind when the pointer moves to another pane", () => {
    renderDropZone({ paneId: "pane-a", position: "center" });

    renderDropZone({ paneId: "pane-b", position: "center" });

    expect(highlight()).toBeNull();
  });
});
