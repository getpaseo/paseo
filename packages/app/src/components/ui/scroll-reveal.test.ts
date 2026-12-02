import { describe, expect, it } from "vitest";
import { getScrollOffsetToRevealItem, resolveInitialScrollIndex } from "./scroll-reveal";

describe("getScrollOffsetToRevealItem", () => {
  it("keeps the offset when the item is already inside the viewport", () => {
    expect(
      getScrollOffsetToRevealItem({
        currentOffset: 40,
        viewportHeight: 200,
        itemTop: 100,
        itemHeight: 40,
      }),
    ).toBe(40);
  });

  it("scrolls up to the item top when the item is above the viewport", () => {
    expect(
      getScrollOffsetToRevealItem({
        currentOffset: 300,
        viewportHeight: 200,
        itemTop: 240,
        itemHeight: 40,
      }),
    ).toBe(240);
  });

  it("scrolls down just far enough to reveal the item bottom", () => {
    expect(
      getScrollOffsetToRevealItem({
        currentOffset: 0,
        viewportHeight: 200,
        itemTop: 380,
        itemHeight: 40,
      }),
    ).toBe(220);
  });

  it("stays put before the viewport has been measured", () => {
    expect(
      getScrollOffsetToRevealItem({
        currentOffset: 120,
        viewportHeight: 0,
        itemTop: 400,
        itemHeight: 40,
      }),
    ).toBe(120);
  });
});

describe("resolveInitialScrollIndex", () => {
  it("stays at the top when the selected item is already in the first viewport", () => {
    expect(resolveInitialScrollIndex({ selectedIndex: 0, itemCount: 20, visibleCount: 5 })).toBe(
      undefined,
    );
    expect(resolveInitialScrollIndex({ selectedIndex: 4, itemCount: 20, visibleCount: 5 })).toBe(
      undefined,
    );
  });

  it("centers a deeper selected item inside the visible viewport", () => {
    expect(resolveInitialScrollIndex({ selectedIndex: 9, itemCount: 236, visibleCount: 5 })).toBe(
      7,
    );
  });

  it("clamps near the end so the bottom viewport stays full", () => {
    expect(resolveInitialScrollIndex({ selectedIndex: 235, itemCount: 236, visibleCount: 5 })).toBe(
      231,
    );
    expect(resolveInitialScrollIndex({ selectedIndex: 19, itemCount: 20, visibleCount: 7 })).toBe(
      13,
    );
  });

  it("returns undefined for empty or out-of-range selections", () => {
    expect(resolveInitialScrollIndex({ selectedIndex: null, itemCount: 20, visibleCount: 5 })).toBe(
      undefined,
    );
    expect(resolveInitialScrollIndex({ selectedIndex: 5, itemCount: 3, visibleCount: 5 })).toBe(
      undefined,
    );
  });
});
