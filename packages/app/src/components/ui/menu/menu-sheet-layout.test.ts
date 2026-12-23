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
  it("adds non-scroll chrome (header, footer, safe area) to scroll content height for flex scrollers", () => {
    expect(
      resolveSheetCanvasScrollContentHeight({
        frameHeight: 600,
        bodyHeight: 500,
        contentEndY: 500,
        scrollLayoutHeight: 400,
        scrollContentHeight: 1100,
        intrinsicScrollHeight: false,
        measuring: true,
      }),
    ).toEqual({ height: 1300, intrinsicScrollHeight: false });
  });

  it("shrinks smoothly for short flex lists without clipping fixed chrome", () => {
    expect(
      resolveSheetCanvasScrollContentHeight({
        frameHeight: 600,
        bodyHeight: 500,
        contentEndY: 500,
        scrollLayoutHeight: 400,
        scrollContentHeight: 90,
        intrinsicScrollHeight: false,
        measuring: true,
      }),
    ).toEqual({ height: 290, intrinsicScrollHeight: false });
  });

  it("keeps a flex scroller when the content end moves before the sheet body reports its new height", () => {
    const initial = resolveSheetCanvasScrollContentHeight({
      frameHeight: 675,
      bodyHeight: 643,
      contentEndY: 643,
      scrollLayoutHeight: 545,
      scrollContentHeight: 888,
      intrinsicScrollHeight: false,
      measuring: true,
    });
    expect(initial.intrinsicScrollHeight).toBe(false);

    expect(
      resolveSheetCanvasScrollContentHeight({
        frameHeight: 675,
        bodyHeight: 643,
        contentEndY: 619,
        scrollLayoutHeight: 545,
        scrollContentHeight: 888,
        intrinsicScrollHeight: initial.intrinsicScrollHeight,
        measuring: false,
      }),
    ).toEqual(initial);
  });

  it("hugs fixed-height scrollers without counting unused maxHeight space", () => {
    const initial = resolveSheetCanvasScrollContentHeight({
      frameHeight: 675,
      bodyHeight: 675,
      contentEndY: 200,
      scrollLayoutHeight: 120,
      scrollContentHeight: 400,
      intrinsicScrollHeight: false,
      measuring: true,
    });
    expect(initial).toEqual({ height: 200, intrinsicScrollHeight: true });

    // Once settled at 200px, bodyHeight equals contentEndY and must keep hugging 200px.
    const settled = resolveSheetCanvasScrollContentHeight({
      frameHeight: 200,
      bodyHeight: 200,
      contentEndY: 200,
      scrollLayoutHeight: 120,
      scrollContentHeight: 400,
      intrinsicScrollHeight: initial.intrinsicScrollHeight,
      measuring: false,
    });
    expect(settled).toEqual({ height: 200, intrinsicScrollHeight: true });

    // If the same mounted scroller switches from fixed-height to flex during a re-measure at
    // maxHeight, clear the intrinsic latch so the sheet grows with the expanded flex body.
    expect(
      resolveSheetCanvasScrollContentHeight({
        frameHeight: 675,
        bodyHeight: 675,
        contentEndY: 675,
        scrollLayoutHeight: 595,
        scrollContentHeight: 400,
        intrinsicScrollHeight: settled.intrinsicScrollHeight,
        measuring: true,
      }),
    ).toEqual({ height: 480, intrinsicScrollHeight: false });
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
