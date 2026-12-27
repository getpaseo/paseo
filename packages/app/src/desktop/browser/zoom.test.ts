import { describe, expect, it } from "vitest";
import {
  BROWSER_ZOOM_LADDER_PERCENT,
  clampBrowserZoomPercent,
  getWebviewZoomPercent,
  resetWebviewZoomPercent,
  setWebviewZoomPercent,
  stepBrowserZoomPercent,
  stepWebviewZoomPercent,
  zoomLevelToPercent,
  zoomPercentToLevel,
  type BrowserFindZoomTarget,
} from "./find-zoom";

interface FakeZoomTarget extends BrowserFindZoomTarget {
  zoomLevel: number;
}

function createFakeZoomTarget(): FakeZoomTarget {
  const target: FakeZoomTarget = {
    zoomLevel: 0,
    getZoomLevel() {
      return target.zoomLevel;
    },
    setZoomLevel(level) {
      target.zoomLevel = level;
    },
  };
  return target;
}

describe("per-pane zoom ladder", () => {
  it("uses the standard Chromium ladder clamped to its bounds", () => {
    expect(BROWSER_ZOOM_LADDER_PERCENT).toEqual([
      25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500,
    ]);
    expect(clampBrowserZoomPercent(10)).toBe(25);
    expect(clampBrowserZoomPercent(9999)).toBe(500);
    expect(clampBrowserZoomPercent(125)).toBe(125);
  });

  it("steps one rung at a time and clamps at the ends", () => {
    expect(stepBrowserZoomPercent(100, 1)).toBe(110);
    expect(stepBrowserZoomPercent(110, 1)).toBe(125);
    expect(stepBrowserZoomPercent(100, -1)).toBe(90);
    expect(stepBrowserZoomPercent(500, 1)).toBe(500);
    expect(stepBrowserZoomPercent(25, -1)).toBe(25);
    expect(stepBrowserZoomPercent(133, 1)).toBe(150);
    expect(stepBrowserZoomPercent(133, -1)).toBe(125);
  });

  it("converts percent to Electron zoom level with the 1.2^level formula", () => {
    expect(zoomPercentToLevel(100)).toBe(0);
    expect(zoomLevelToPercent(0)).toBe(100);
    expect(zoomLevelToPercent(zoomPercentToLevel(125))).toBe(125);
    expect(zoomLevelToPercent(zoomPercentToLevel(75))).toBe(75);
    expect(zoomLevelToPercent(zoomPercentToLevel(200))).toBe(200);
  });
});

describe("per-pane zoom on a webview", () => {
  it("applies zoom only to the target webview and reads it back", () => {
    const target = createFakeZoomTarget();
    const other = createFakeZoomTarget();

    expect(setWebviewZoomPercent(target, 150)).toBe(150);

    expect(getWebviewZoomPercent(target)).toBe(150);
    expect(getWebviewZoomPercent(other)).toBe(100);
  });

  it("steps zoom in and out on one webview without touching another", () => {
    const target = createFakeZoomTarget();
    const other = createFakeZoomTarget();

    expect(stepWebviewZoomPercent(target, 1)).toBe(110);
    expect(stepWebviewZoomPercent(target, 1)).toBe(125);
    expect(stepWebviewZoomPercent(target, -1)).toBe(110);

    expect(getWebviewZoomPercent(other)).toBe(100);
  });

  it("resets zoom to 100 percent on that webview only", () => {
    const target = createFakeZoomTarget();
    const other = createFakeZoomTarget();
    setWebviewZoomPercent(target, 200);
    setWebviewZoomPercent(other, 125);

    expect(resetWebviewZoomPercent(target)).toBe(100);
    expect(getWebviewZoomPercent(target)).toBe(100);
    expect(getWebviewZoomPercent(other)).toBe(125);
  });

  it("fails safe when no resident webview resolves or the zoom API is missing", () => {
    expect(getWebviewZoomPercent(null)).toBeNull();
    expect(setWebviewZoomPercent(null, 150)).toBeNull();
    expect(setWebviewZoomPercent({}, 150)).toBeNull();
    expect(stepWebviewZoomPercent({}, 1)).toBeNull();
  });

  // Per-profile persistence itself is covered against the real catalog in
  // desktop's browser-profile-catalog tests. This asserts only the
  // carry-over step this module owns: a percent read from one guest applies
  // unchanged onto its replacement (restore on attach), while another
  // profile's guest keeps its own level.
  it("carries a percent read from one webview onto its replacement guest", () => {
    const firstDefault = createFakeZoomTarget();
    expect(stepWebviewZoomPercent(firstDefault, 1)).toBe(110);
    const storedPercent = getWebviewZoomPercent(firstDefault);
    expect(storedPercent).toBe(110);

    const replacedDefault = createFakeZoomTarget();
    const workTab = createFakeZoomTarget();

    expect(setWebviewZoomPercent(replacedDefault, storedPercent ?? 100)).toBe(110);
    expect(getWebviewZoomPercent(replacedDefault)).toBe(110);
    expect(getWebviewZoomPercent(workTab)).toBe(100);
    expect(getWebviewZoomPercent(firstDefault)).toBe(110);
  });
});
