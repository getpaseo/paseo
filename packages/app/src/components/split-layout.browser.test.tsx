import React, { act, Profiler, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type { SplitNode } from "@/stores/workspace-layout-store";
import { SplitLayout, type SplitLayoutProps } from "./split-layout";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;
let mounts: string[] = [];

beforeEach(() => {
  container = document.createElement("div");
  Object.assign(container.style, {
    position: "fixed",
    left: "0px",
    top: "0px",
    width: "801px",
    height: "601px",
    display: "flex",
    flexDirection: "column",
  });
  document.body.appendChild(container);
  root = createRoot(container);
  mounts = [];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function pane(id: string, hidden = false): SplitNode {
  return { kind: "pane", pane: { id, tabIds: [], focusedTabId: null, hidden } };
}

function group(id: string, direction: "horizontal" | "vertical", children: SplitNode[]): SplitNode {
  const sizes = children.map(() => 1 / children.length);
  return { kind: "group", group: { id, direction, children, sizes } };
}

/** Two columns, the right one split into two rows. */
const NESTED = group("columns", "horizontal", [
  pane("left"),
  group("rows", "vertical", [pane("top"), pane("bottom")]),
]);

const PANE_STYLE = { flex: 1 };

function Pane({ paneId, availableWidth }: { paneId: string; availableWidth: number }) {
  useEffect(() => {
    mounts.push(paneId);
  }, [paneId]);
  return (
    <div data-testid={`pane-${paneId}`} data-width={availableWidth} style={PANE_STYLE}>
      {paneId}
    </div>
  );
}

function renderPane(paneId: string, frame: { availableWidth: number }) {
  return <Pane paneId={paneId} availableWidth={frame.availableWidth} />;
}

function ignoreResize() {}

function show(props: Partial<SplitLayoutProps> & { root: SplitNode }) {
  act(() => {
    root.render(
      <SplitLayout
        savedSizes={undefined}
        maximizedPaneId={null}
        windowChromeCorners="none"
        availableWidth={801}
        renderPane={renderPane}
        onResize={ignoreResize}
        {...props}
      />,
    );
  });
}

function paneElement(paneId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid="pane-${paneId}"]`);
  if (!element) throw new Error(`Pane ${paneId} is not rendered`);
  return element;
}

function paneBounds(paneId: string) {
  const { left, top, width, height } = paneElement(paneId).getBoundingClientRect();
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function dividers(): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-testid="workspace-split-resize-handle"]'),
  );
}

describe("SplitLayout", () => {
  it("draws nested splits, one rendered pane per leaf", async () => {
    show({ root: NESTED });

    await vi.waitFor(() => {
      expect(paneBounds("left")).toEqual({ left: 0, top: 0, width: 400, height: 601 });
      expect(paneBounds("top")).toEqual({ left: 401, top: 0, width: 400, height: 300 });
      expect(paneBounds("bottom")).toEqual({ left: 401, top: 301, width: 400, height: 300 });
    });
    expect(paneElement("left").dataset.width).toBe("400");
    expect(paneElement("top").dataset.width).toBe("400");
    expect(dividers()).toHaveLength(2);
  });

  it("draws the sizes the user saved for a group", async () => {
    show({ root: NESTED, savedSizes: { columns: [0.25, 0.75] } });

    await vi.waitFor(() => expect(paneBounds("left").width).toBe(200));
    expect(paneBounds("top").width).toBe(600);
  });

  it("reports the new sizes once when a divider is dragged", async () => {
    const onResize = vi.fn();
    show({ root: group("columns", "horizontal", [pane("left"), pane("right")]), onResize });
    await vi.waitFor(() => expect(paneBounds("left").width).toBe(400));

    const separator = document.querySelector<HTMLElement>(
      '[data-testid="workspace-split-resize-handle-separator"]',
    );
    if (!separator) throw new Error("The divider has no hit area");
    await act(() =>
      userEvent.dragAndDrop(separator, container, { targetPosition: { x: 600, y: 300 } }),
    );

    expect(onResize).toHaveBeenCalledTimes(1);
    const [groupId, sizes] = onResize.mock.calls[0] as [string, number[]];
    expect(groupId).toBe("columns");
    expect(sizes[0]).toBeCloseTo(0.75, 1);
    expect(sizes[1]).toBeCloseTo(0.25, 1);
  });

  it("follows a dragged divider without committing React for each move", async () => {
    const onCommit = vi.fn();
    act(() => {
      root.render(
        <Profiler id="split" onRender={onCommit}>
          <SplitLayout
            root={group("columns", "horizontal", [pane("left"), pane("right")])}
            savedSizes={undefined}
            maximizedPaneId={null}
            windowChromeCorners="none"
            availableWidth={801}
            renderPane={renderPane}
            onResize={ignoreResize}
          />
        </Profiler>,
      );
    });
    await vi.waitFor(() => expect(paneBounds("left").width).toBe(400));
    const separator = document.querySelector<HTMLElement>(
      '[data-testid="workspace-split-resize-handle-separator"]',
    );
    if (!separator) throw new Error("The divider has no hit area");
    const pointer = (type: string, target: EventTarget, clientX: number) =>
      target.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerId: 1, clientX, clientY: 300 }),
      );
    act(() => {
      pointer("pointerdown", separator, 400);
    });
    onCommit.mockClear();

    for (const clientX of [420, 440, 460, 480, 500]) {
      act(() => {
        pointer("pointermove", window, clientX);
      });
      await vi.waitFor(() => expect(paneBounds("left").width).toBeCloseTo(clientX, -1));
    }
    expect(onCommit).not.toHaveBeenCalled();
    act(() => {
      pointer("pointerup", window, 500);
    });
  });

  it("gives a hidden pane's space to its sibling and drops the divider", async () => {
    show({ root: group("columns", "horizontal", [pane("left"), pane("right", true)]) });

    await vi.waitFor(() => expect(paneBounds("left").width).toBe(801));
    expect(dividers()).toHaveLength(0);
  });

  it("keeps a lone pane mounted when it is split", () => {
    show({ root: pane("left") });
    show({ root: group("columns", "horizontal", [pane("left"), pane("right")]) });

    expect(mounts).toEqual(["left", "right"]);
  });

  it("renormalizes visible siblings during drag and commits stored sizes once when a third pane is hidden", async () => {
    const onResize = vi.fn();
    const threePanes: SplitNode = {
      kind: "group",
      group: {
        id: "columns",
        direction: "horizontal",
        sizes: [0.25, 0.25, 0.5],
        children: [pane("left"), pane("middle"), pane("right", true)],
      },
    };
    show({ root: threePanes, onResize });
    await vi.waitFor(() => expect(paneBounds("left").width).toBe(400));

    const separator = document.querySelector<HTMLElement>(
      '[data-testid="workspace-split-resize-handle-separator"]',
    );
    if (!separator) throw new Error("The divider has no hit area");
    const pointer = (type: string, target: EventTarget, clientX: number) =>
      target.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerId: 1, clientX, clientY: 300 }),
      );

    act(() => {
      pointer("pointerdown", separator, 400);
      pointer("pointermove", window, 480);
    });
    // +80px on 801px container => deltaRatio ~ +0.10 => left 0.35 / visibleTotal 0.50 = 70% (~560px).
    await vi.waitFor(() => expect(paneBounds("left").width).toBeCloseTo(560, -1));
    expect(onResize).not.toHaveBeenCalled();

    act(() => {
      pointer("pointerup", window, 480);
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    const [groupId, sizes] = onResize.mock.calls[0] as [string, number[]];
    expect(groupId).toBe("columns");
    expect(sizes[0]).toBeCloseTo(0.35, 2);
    expect(sizes[1]).toBeCloseTo(0.15, 2);
    expect(sizes[2]).toBe(0.5);
  });
});
