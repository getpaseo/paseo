import { act, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { OVERLAY_Z } from "@/lib/overlay-root";
import { presentBrowserWebview } from "@/desktop/browser/resident-webviews";
import { ResizeHandle } from "./resize-handle";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const noop = () => {};
const paneStyle = { width: 300, flex: "none" } as const;
const dockContentStyle = { flex: 1, height: 300 } as const;
const dockWrapperStyle = {
  position: "absolute",
  left: 0,
  top: 0,
  bottom: 0,
  zIndex: 2,
  display: "flex",
  flexDirection: "row",
} as const;
function dockStyle(dockWidth: number) {
  return {
    width: dockWidth,
    flex: "none",
    display: "flex",
    position: "relative",
    height: 300,
  } as const;
}
const baseProps = {
  direction: "horizontal" as const,
  readContainerSize: () => 800,
  onPreviewResizeSplit: noop,
  onResizeSplit: noop,
};

function renderRow(row: HTMLElement, hitAreaAlignment?: "center" | "end") {
  const root = createRoot(row);
  act(() =>
    root.render(
      <>
        <div data-testid="pane" style={paneStyle} />
        <ResizeHandle
          {...baseProps}
          groupId="group-a"
          index={0}
          hitAreaAlignment={hitAreaAlignment}
          sizes={[0.5, 0.5]}
        />
      </>,
    ),
  );
  const bands = document.querySelectorAll('#overlay-root [role="separator"]');
  return bands[bands.length - 1] as HTMLElement;
}

it("keeps the split divider draggable over browser page content", async () => {
  const page = document.createElement("div");
  page.style.cssText = "position:fixed;left:200px;top:0;width:500px;height:400px";
  const row = document.createElement("div");
  row.style.cssText = "position:fixed;left:300px;top:40px;width:800px;height:300px;display:flex";
  document.body.append(page, row);
  presentBrowserWebview("b1", document.createElement("div"), page, page, { mode: "responsive" });

  const hit = renderRow(row);
  expect(hit, "hit area must live in the overlay plane").toBeTruthy();
  expect(document.elementFromPoint(598, 200), "hit area must sit over the page").toBe(hit);

  // A pane resizes without resizing the 1px line (its flex is an animated style), so the hit
  // area has to follow the divider without another React render.
  const pane = row.querySelector('[data-testid="pane"]') as HTMLElement;
  await act(async () => {
    pane.style.width = "200px";
  });
  await expect.poll(() => document.elementFromPoint(498, 200), { timeout: 2_000 }).toBe(hit);
  expect(Number(getComputedStyle(hit).zIndex)).toBeLessThan(OVERLAY_Z.floating);
});

it("keeps an end-aligned hit area on the divider's trailing edge", () => {
  const row = document.createElement("div");
  row.style.cssText = "position:fixed;left:100px;top:20px;width:400px;height:200px;display:flex";
  document.body.append(row);
  const hit = renderRow(row, "end");
  expect(hit, "end-aligned hit area must live in the overlay plane").toBeTruthy();
  expect(
    Math.round(hit.getBoundingClientRect().left),
    "end alignment must keep the band on the divider's trailing edge",
  ).toBe(400);
});

it("keeps the portaled hit area draggable after its dock moves", async () => {
  const onPreview = vi.fn();
  const onResize = vi.fn();
  const host = document.createElement("div");
  host.style.cssText =
    "position:fixed;left:0;top:0;width:1200px;height:300px;display:flex;justify-content:flex-end";
  document.body.append(host);
  const root = createRoot(host);
  const renderDock = (dockWidth: number) =>
    act(() =>
      root.render(
        <div style={dockStyle(dockWidth)}>
          <div data-testid="dock-content" style={dockContentStyle} />
          <div style={dockWrapperStyle}>
            <ResizeHandle
              {...baseProps}
              testID="explorer-dock-handle"
              groupId="explorer-dock"
              index={0}
              hitAreaAlignment="end"
              sizes={[dockWidth / 1200, 1 - dockWidth / 1200]}
              onPreviewResizeSplit={onPreview}
              onResizeSplit={onResize}
            />
          </div>
        </div>,
      ),
    );
  try {
    await renderDock(480);
    const hit =
      document.querySelector<HTMLElement>('[data-testid="explorer-dock-handle-separator"]') ??
      (document.querySelectorAll('#overlay-root [role="separator"]')[
        document.querySelectorAll('#overlay-root [role="separator"]').length - 1
      ] as HTMLElement | undefined);
    expect(hit, "hit area must live in the overlay plane").toBeTruthy();
    expect(
      hit!.getBoundingClientRect().height,
      "hit area must span the dock height",
    ).toBeGreaterThan(0);
    expect(document.elementFromPoint(725, 150), "first press must hit the divider").toBe(hit);

    // The dock widens without the handle or its window changing size: only an ancestor moves.
    // Assert in the same frame the render commits: a later frame can remeasure for unrelated
    // reasons (an observer on the document), which would hide a stale hit area.
    await renderDock(560);
    expect(
      Math.round(hit!.getBoundingClientRect().left),
      "hit area must follow the divider when its dock moves",
    ).toBe(640);
    expect(
      document.elementFromPoint(645, 150),
      "second press at the moved divider must hit the divider",
    ).toBe(hit);

    // A second real press at the visible divider must start a drag. A synthetic press has no
    // active pointer for the browser to capture, so stand in for capture on this element.
    hit!.setPointerCapture = () => {};
    hit!.releasePointerCapture = () => {};
    hit!.hasPointerCapture = () => false;
    act(() => {
      hit!.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 7,
          bubbles: true,
          cancelable: true,
          clientX: 645,
          clientY: 150,
          button: 0,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerId: 7,
          bubbles: true,
          cancelable: true,
          clientX: 565,
          clientY: 150,
        }),
      );
    });
    expect(onPreview, "second press at the moved divider must start a drag").toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          pointerId: 7,
          bubbles: true,
          cancelable: true,
          clientX: 565,
          clientY: 150,
        }),
      );
    });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("repositions the portaled hit area at the visible divider after a real drag", async () => {
  const onPreview = vi.fn();
  const onResize = vi.fn();
  let capturedWidth = 480;
  function StatefulDock() {
    const [width, setWidth] = useState(480);
    capturedWidth = width;
    const nextWidth = useCallback((_groupId: string, sizes: number[]) => {
      onPreview(sizes);
      setWidth(Math.round(sizes[0] * 1200));
    }, []);
    const commitWidth = useCallback((_groupId: string, sizes: number[]) => {
      onResize(sizes);
      setWidth(Math.round(sizes[0] * 1200));
    }, []);
    return (
      <div style={dockStyle(width)}>
        <div data-testid="dock-content" style={dockContentStyle} />
        <div style={dockWrapperStyle}>
          <ResizeHandle
            {...baseProps}
            testID="explorer-drag-handle"
            groupId="explorer-drag"
            index={0}
            hitAreaAlignment="end"
            sizes={[width / 1200, 1 - width / 1200]}
            onPreviewResizeSplit={nextWidth}
            onResizeSplit={commitWidth}
          />
        </div>
      </div>
    );
  }
  const host = document.createElement("div");
  host.style.cssText =
    "position:fixed;left:0;top:0;width:1200px;height:300px;display:flex;justify-content:flex-end";
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<StatefulDock />);
    });
    const hit = document.querySelector<HTMLElement>(
      '[data-testid="explorer-drag-handle-separator"]',
    );
    expect(hit, "hit area must live in the overlay plane").toBeTruthy();
    expect(document.elementFromPoint(725, 150), "first press must hit the divider").toBe(hit);

    // A synthetic press has no active pointer for the browser to capture, so stand in for
    // capture on this element, as a real browser press would do.
    hit!.setPointerCapture = () => {};
    hit!.releasePointerCapture = () => {};
    hit!.hasPointerCapture = () => false;
    const press = (x: number) => {
      act(() => {
        hit!.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerId: 9,
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: 150,
            button: 0,
          }),
        );
      });
    };
    const move = (x: number) => {
      act(() => {
        window.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId: 9,
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: 150,
          }),
        );
      });
    };
    const release = (x: number) => {
      act(() => {
        window.dispatchEvent(
          new PointerEvent("pointerup", {
            pointerId: 9,
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: 150,
          }),
        );
      });
    };
    press(725);
    move(845);
    // 120px on an 800px container is a 0.15 ratio: 480px + 0.15 * 1200 = 660px.
    expect(capturedWidth, "the drag must move the dock").toBe(660);
    release(845);
    expect(onResize, "the drag must commit on release").toHaveBeenCalled();
    expect(capturedWidth, "the dock must stay at the dragged width").toBe(660);

    // The visible divider for a 660px dock in a 1200px host ends at x=540. After release the
    // hit area must have been remeasured there (the drag gate reset), so a fresh press at the
    // visible line hits the divider and starts another drag.
    expect(
      document.elementFromPoint(545, 150),
      "after release a press at the visible divider must hit the divider",
    ).toBe(hit);
    onPreview.mockClear();
    press(545);
    move(595);
    expect(
      onPreview,
      "a press at the visible divider after release must start a drag",
    ).toHaveBeenCalled();
    release(595);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
