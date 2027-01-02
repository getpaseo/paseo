import { describe, expect, it } from "vitest";
import {
  advancePaintWindow,
  EMPTY_PAINT_WINDOW,
  openPaintWindow,
  showsViewport,
  type PaintWindow,
} from "./paint-window";

const VIEWPORT = 800;

function settle(input: { top: number; documentHeight: number; from?: PaintWindow }): {
  window: PaintWindow;
  steps: number;
} {
  let window = input.from ?? openPaintWindow({ ...input, viewportHeight: VIEWPORT });
  for (let steps = 0; ; steps += 1) {
    const next = advancePaintWindow(window, {
      top: input.top,
      viewportHeight: VIEWPORT,
      documentHeight: input.documentHeight,
    });
    if (next === window) return { window, steps };
    window = next;
  }
}

describe("paint window", () => {
  it("opens on two viewports so the first frame of a diff is quick", () => {
    const window = openPaintWindow({
      top: 0,
      viewportHeight: VIEWPORT,
      documentHeight: 100_000,
    });
    expect(window).toEqual({ top: 0, bottom: 2 * VIEWPORT, full: false });
  });

  it("opens around a restored offset", () => {
    const window = openPaintWindow({
      top: 40_000,
      viewportHeight: VIEWPORT,
      documentHeight: 100_000,
    });
    expect(window).toEqual({ top: 39_600, bottom: 41_200, full: false });
  });

  it("grows to six viewports each way, then rests", () => {
    const { window, steps } = settle({ top: 40_000, documentHeight: 100_000 });
    expect(window).toEqual({ top: 35_200, bottom: 45_600, full: true });
    expect(steps).toBe(3);
  });

  it("holds a whole diff of up to thirteen viewports, so flinging through it never moves the window", () => {
    const documentHeight = 13 * VIEWPORT;
    const { window } = settle({ top: 0, documentHeight });
    expect(window).toEqual({ top: 0, bottom: documentHeight, full: true });
    for (let top = 0; top <= documentHeight - VIEWPORT; top += 37) {
      expect(advancePaintWindow(window, { top, viewportHeight: VIEWPORT, documentHeight })).toBe(
        window,
      );
    }
  });

  it("shows nothing before it opens", () => {
    const view = { top: 0, viewportHeight: VIEWPORT, documentHeight: 5_000 };
    expect(showsViewport(EMPTY_PAINT_WINDOW, view)).toBe(false);
    expect(showsViewport(openPaintWindow(view), view)).toBe(true);
  });

  it("rests until less than three viewports are left in a direction", () => {
    const documentHeight = 100_000;
    const { window } = settle({ top: 40_000, documentHeight });
    const at = (top: number) =>
      advancePaintWindow(window, { top, viewportHeight: VIEWPORT, documentHeight });
    expect(at(40_000 + 3 * VIEWPORT)).toBe(window);
    expect(at(40_000 - 3 * VIEWPORT)).toBe(window);
    expect(at(40_000 + 3 * VIEWPORT + 1)).not.toBe(window);
    expect(at(40_000 - 3 * VIEWPORT - 1)).not.toBe(window);
  });

  it("keeps the viewport painted at every step of a scroll through a long diff", () => {
    const documentHeight = 100_000;
    let window = settle({ top: 0, documentHeight }).window;
    for (let top = 0; top <= documentHeight - VIEWPORT; top += 400) {
      window = advancePaintWindow(window, { top, viewportHeight: VIEWPORT, documentHeight });
      expect(window.top).toBeLessThanOrEqual(top);
      expect(window.bottom).toBeGreaterThanOrEqual(top + VIEWPORT);
      expect(window.bottom - window.top).toBeLessThanOrEqual(15 * VIEWPORT);
    }
  });

  it("reopens small around a jump outside the window", () => {
    const documentHeight = 100_000;
    const { window } = settle({ top: 0, documentHeight });
    expect(
      advancePaintWindow(window, { top: 60_000, viewportHeight: VIEWPORT, documentHeight }),
    ).toEqual({ top: 59_600, bottom: 61_200, full: false });
  });

  it("covers a diff shorter than the viewport in one step", () => {
    const { window, steps } = settle({ top: 0, documentHeight: 200 });
    expect(window).toEqual({ top: 0, bottom: 200, full: true });
    expect(steps).toBe(0);
  });

  it("grows again when the diff gets taller", () => {
    const { window } = settle({ top: 0, documentHeight: 200 });
    const grown = settle({ top: 0, documentHeight: 100_000, from: window });
    expect(grown.window).toEqual({ top: 0, bottom: 13 * VIEWPORT, full: true });
  });

  it("ignores a rubber-band overscroll", () => {
    const { window } = settle({ top: 0, documentHeight: 100_000 });
    expect(
      advancePaintWindow(window, { top: -300, viewportHeight: VIEWPORT, documentHeight: 100_000 }),
    ).toBe(window);
  });
});
