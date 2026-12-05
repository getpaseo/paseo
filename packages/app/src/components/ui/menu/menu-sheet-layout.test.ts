import { describe, expect, it } from "vitest";
import {
  getMenuSheetBottomPadding,
  resolveSheetCanvasScrollContentHeight,
  resolveSheetCanvasStaticContentHeight,
} from "./menu-sheet-layout";

describe("getMenuSheetBottomPadding", () => {
  it("keeps breathing room below the last row when there is no system inset", () => {
    expect(
      getMenuSheetBottomPadding({
        safeAreaBottom: 0,
        breathingRoom: 4,
      }),
    ).toBe(4);
  });

  it("adds breathing room after the system navigation inset", () => {
    expect(
      getMenuSheetBottomPadding({
        safeAreaBottom: 48,
        breathingRoom: 4,
      }),
    ).toBe(52);
  });
});

describe("resolveSheetCanvasScrollContentHeight", () => {
  it("adds non-scroll chrome (header, footer, safe area) to scroll content height", () => {
    expect(
      resolveSheetCanvasScrollContentHeight({
        frameHeight: 600,
        scrollLayoutHeight: 400,
        scrollContentHeight: 1100,
      }),
    ).toBe(1300);
  });

  it("shrinks smoothly for short lists without clipping fixed chrome", () => {
    expect(
      resolveSheetCanvasScrollContentHeight({
        frameHeight: 600,
        scrollLayoutHeight: 400,
        scrollContentHeight: 90,
      }),
    ).toBe(290);
  });
});

describe("resolveSheetCanvasStaticContentHeight", () => {
  it("sums sheet header, static content height, and bottom safe area", () => {
    expect(
      resolveSheetCanvasStaticContentHeight({
        headerHeight: 44,
        staticHeight: 120,
        safeAreaBottom: 48,
      }),
    ).toBe(212);
  });
});
