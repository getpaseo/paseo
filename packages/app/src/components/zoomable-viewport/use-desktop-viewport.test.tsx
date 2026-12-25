// @vitest-environment jsdom
import React, { act } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOUBLE_CLICK_DISTANCE_PX,
  DOUBLE_CLICK_MS,
  ZOOM_IN_FACTOR,
  ZOOM_OUT_FACTOR,
  isDoubleClick,
  useDesktopViewport,
  wheelZoomFactor,
} from "./use-desktop-viewport";

const CONTENT_SIZE = { width: 1600, height: 1000 };
const FIT_PADDING = { padding: 100 };

type ViewportApi = ReturnType<typeof useDesktopViewport>;

function renderViewportHook() {
  let latest!: ViewportApi;
  function Harness() {
    latest = useDesktopViewport({ contentSize: CONTENT_SIZE, fit: FIT_PADDING });
    return null;
  }
  render(<Harness />);
  act(() => {
    latest.setViewport({ width: 800, height: 600 });
  });
  return () => latest;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useDesktopViewport", () => {
  it("clamps wheelZoomFactor within zoom in/out bounds", () => {
    expect(wheelZoomFactor(0)).toBe(1);
    expect(wheelZoomFactor(-500)).toBe(ZOOM_IN_FACTOR);
    expect(wheelZoomFactor(500)).toBe(ZOOM_OUT_FACTOR);
  });

  it("fits content, hit-tests inside vs outside, zooms by wheel, pans from snapshot, and resets", () => {
    const getApi = renderViewportHook();

    // Fitted 600x375 centered at (400, 300) => x: 100..700, y: 112.5..487.5.
    expect(getApi().fittedContent).toEqual({ width: 600, height: 375 });
    expect(getApi().canPan).toBe(false);
    expect(getApi().isPointInsideContent({ x: 400, y: 300 })).toBe(true);
    expect(getApi().isPointInsideContent({ x: 20, y: 20 })).toBe(false);

    // Zoom in twice until content overflows viewport width (600 * 1.25^2 = 937.5 > 800).
    act(() => {
      getApi().zoomByWheel(-100, { x: 400, y: 300 });
      getApi().zoomByWheel(-100, { x: 400, y: 300 });
    });
    expect(getApi().transform.scale).toBeCloseTo(ZOOM_IN_FACTOR ** 2, 4);
    expect(getApi().canPan).toBe(true);

    const start = getApi().snapshotTransform();
    act(() => {
      getApi().panFrom(start, { x: 40, y: 10 });
    });
    expect(getApi().transform.x).toBe(40);
    expect(getApi().transform.y).toBe(0);

    act(() => {
      getApi().reset();
    });
    expect(getApi().transform).toEqual({ scale: 1, x: 0, y: 0 });
    expect(getApi().canPan).toBe(false);
  });

  it("recognizes double-clicks only within the configured time and distance thresholds", () => {
    const first = { time: 1000, x: 400, y: 300 };
    expect(isDoubleClick(null, first)).toBe(false);
    expect(isDoubleClick(first, { time: 1000 + DOUBLE_CLICK_MS, x: 403, y: 304 })).toBe(true);
    expect(isDoubleClick(first, { time: 1000 + DOUBLE_CLICK_MS + 1, x: 400, y: 300 })).toBe(false);
    expect(
      isDoubleClick(first, { time: 1100, x: 400 + DOUBLE_CLICK_DISTANCE_PX + 1, y: 300 }),
    ).toBe(false);
  });
});
