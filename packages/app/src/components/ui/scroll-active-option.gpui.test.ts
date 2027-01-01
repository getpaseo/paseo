import { describe, expect, it } from "vitest";
import {
  computeScrollOffsetToRevealOption,
  createActiveOptionScroller,
  type MeasurableNode,
} from "./scroll-active-option.gpui";

function fakeNode(rect: { y: number; height: number } | null): MeasurableNode {
  return {
    measureInWindow(callback) {
      if (!rect) return;
      callback(0, rect.y, 200, rect.height);
    },
  };
}

function fakeScrollView(input: {
  containerY: number;
  containerHeight: number;
  scrollY: number;
  onScrollTo: (y: number) => void;
}) {
  return {
    getNativeScrollRef: () => fakeNode({ y: input.containerY, height: input.containerHeight }),
    getInnerViewRef: () => fakeNode({ y: input.containerY - input.scrollY, height: 600 }),
    scrollTo(options: { y?: number; animated?: boolean }) {
      input.onScrollTo(options.y ?? 0);
      expect(options.animated).toBe(false);
    },
  };
}

describe("scrollActiveOptionIntoView (GPUI)", () => {
  it("computes minimal scroll offsets to reveal options above or below the viewport", () => {
    // Fully visible: no scroll.
    expect(
      computeScrollOffsetToRevealOption({ y: 150, height: 40 }, { y: 100, height: 200 }, { y: 50 }),
    ).toBeNull();

    // Below viewport bottom (row 310..350, container 100..300, scrollY 50): scroll down 50 to 100.
    expect(
      computeScrollOffsetToRevealOption({ y: 310, height: 40 }, { y: 100, height: 200 }, { y: 50 }),
    ).toBe(100);

    // Above viewport top (row 70..110, container 100..300, scrollY 50): scroll up 30 to 20.
    expect(
      computeScrollOffsetToRevealOption({ y: 70, height: 40 }, { y: 100, height: 200 }, { y: 50 }),
    ).toBe(20);

    // Clamps to 0 when scrolling above the top with a 1px border offset on innerView.
    expect(
      computeScrollOffsetToRevealOption({ y: 80, height: 40 }, { y: 100, height: 200 }, { y: 101 }),
    ).toBe(0);

    // Ignores degenerate heights.
    expect(
      computeScrollOffsetToRevealOption({ y: 310, height: 0 }, { y: 100, height: 200 }, { y: 50 }),
    ).toBeNull();
    expect(
      computeScrollOffsetToRevealOption({ y: 310, height: 40 }, { y: 100, height: 0 }, { y: 50 }),
    ).toBeNull();
  });

  it("scrolls registered options into view and cleans up on unregister", () => {
    const scroller = createActiveOptionScroller();
    const calls: number[] = [];
    const scrollView = fakeScrollView({
      containerY: 100,
      containerHeight: 200,
      scrollY: 50,
      onScrollTo: (y) => calls.push(y),
    });

    scroller.register("opt-7", fakeNode({ y: 310, height: 40 }));
    scroller.scrollIntoView({ current: scrollView }, "opt-7");
    expect(calls).toEqual([100]);

    // Missing or undefined ids do nothing.
    scroller.scrollIntoView({ current: scrollView }, undefined);
    scroller.scrollIntoView({ current: scrollView }, "opt-missing");
    expect(calls).toEqual([100]);

    // Unregistering with null removes the node so subsequent scrolls no-op.
    scroller.register("opt-7", null);
    scroller.scrollIntoView({ current: scrollView }, "opt-7");
    expect(calls).toEqual([100]);
  });

  it("falls back cleanly when measureInWindow does not invoke its callback (unmounted node)", () => {
    const scroller = createActiveOptionScroller();
    const calls: number[] = [];
    const scrollView = fakeScrollView({
      containerY: 100,
      containerHeight: 200,
      scrollY: 0,
      onScrollTo: (y) => calls.push(y),
    });

    scroller.register("opt-unmounted", fakeNode(null));
    scroller.scrollIntoView({ current: scrollView }, "opt-unmounted");
    expect(calls).toEqual([]);
  });
});
