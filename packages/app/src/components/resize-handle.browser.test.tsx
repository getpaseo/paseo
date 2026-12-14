import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { OVERLAY_Z } from "@/lib/overlay-root";
import { presentBrowserWebview } from "@/desktop/browser/resident-webviews";
import { ResizeHandle } from "./resize-handle";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const noop = () => {};
const paneStyle = { width: 300, flex: "none" } as const;
const baseProps = {
  direction: "horizontal" as const,
  containerSize: 800,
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
