import { describe, expect, it } from "vitest";
import {
  CHAT_OUTLINE_MAX_TICKS,
  computeOutlineListPopoverPosition,
  computeOutlineListScrollTop,
  computeOutlineListVirtualSlice,
  createActivePromptPublisher,
  isLongChatOutline,
  isTouchOutlinePress,
  OUTLINE_MAGNIFY_RADIUS,
  promptTickMagnification,
  resolveActiveChatOutlineTick,
  resolveActivePromptSeq,
  resolveChatOutlineTickRange,
  resolveOutlineListCenterIndex,
  resolveTickRepresentativePromptIndex,
  resolveWheelScrollDeltaY,
  shouldAcceptPromptIndexEpoch,
  type ChatOutlinePrompt,
} from "./model";

describe("chat outline prompt index epoch", () => {
  it("accepts only the authoritative timeline epoch", () => {
    expect(shouldAcceptPromptIndexEpoch("epoch-2", "epoch-2")).toBe(true);
    expect(shouldAcceptPromptIndexEpoch("epoch-2", "epoch-1")).toBe(false);
  });
});

function prompt(seq: number): ChatOutlinePrompt {
  return { seq, timestamp: new Date(seq).toISOString(), preview: `prompt ${seq}` };
}

describe("promptTickMagnification", () => {
  it("peaks under the pointer and decays to nothing at the radius", () => {
    expect(promptTickMagnification(0)).toBe(1);
    expect(promptTickMagnification(OUTLINE_MAGNIFY_RADIUS)).toBe(0);
    expect(promptTickMagnification(OUTLINE_MAGNIFY_RADIUS + 10)).toBe(0);
  });

  it("falls off monotonically and symmetrically around the pointer", () => {
    const above = [0, 1, 2, 3].map((distance) => promptTickMagnification(distance));
    const below = [0, -1, -2, -3].map((distance) => promptTickMagnification(distance));

    expect(above).toEqual(below);
    expect(above).toEqual([...above].sort((left, right) => right - left));
  });
});

describe("resolveActivePromptSeq", () => {
  const prompts = [prompt(2), prompt(9), prompt(20)];

  it("marks the prompt whose turn the reading position sits in", () => {
    expect(resolveActivePromptSeq(prompts, 9)).toBe(9);
    expect(resolveActivePromptSeq(prompts, 14)).toBe(9);
    expect(resolveActivePromptSeq(prompts, 20)).toBe(20);
    expect(resolveActivePromptSeq(prompts, 99)).toBe(20);
  });

  it("marks nothing above the first prompt or without a reading position", () => {
    expect(resolveActivePromptSeq(prompts, 1)).toBeNull();
    expect(resolveActivePromptSeq(prompts, null)).toBeNull();
    expect(resolveActivePromptSeq([], 42)).toBeNull();
  });
});

describe("createActivePromptPublisher", () => {
  it("notifies subscribers only when the active prompt changes", () => {
    const publisher = createActivePromptPublisher();
    let notifications = 0;
    const unsubscribe = publisher.subscribe(() => {
      notifications += 1;
    });

    publisher.publish(9);
    publisher.publish(9);
    publisher.publish(20);
    unsubscribe();
    publisher.publish(null);

    expect(notifications).toBe(2);
    expect(publisher.getActiveSeq()).toBeNull();
  });
});

describe("long chat outline threshold and tick mapping", () => {
  it("switches to the 24-tick outline only above 24 prompts", () => {
    expect(CHAT_OUTLINE_MAX_TICKS).toBe(24);
    expect(isLongChatOutline(2)).toBe(false);
    expect(isLongChatOutline(24)).toBe(false);
    expect(isLongChatOutline(25)).toBe(true);
    expect(isLongChatOutline(150)).toBe(true);
  });

  it("partitions prompts across 24 ticks with zero gaps or overlaps", () => {
    for (const totalPrompts of [25, 40, 150, 500]) {
      const ranges = Array.from({ length: CHAT_OUTLINE_MAX_TICKS }, (_, tickIndex) =>
        resolveChatOutlineTickRange(tickIndex, totalPrompts),
      );
      expect(ranges[0]?.start).toBe(0);
      expect(ranges[ranges.length - 1]?.end).toBe(totalPrompts);
      for (let tickIndex = 0; tickIndex < ranges.length; tickIndex += 1) {
        const range = ranges[tickIndex]!;
        expect(range.end).toBeGreaterThan(range.start);
        if (tickIndex > 0) {
          expect(range.start).toBe(ranges[tickIndex - 1]!.end);
        }
      }
    }

    // Check exact tick 6 of 24 (index 5) at 150 prompts: [31, 37) => 1-based prompts 32..37
    expect(resolveChatOutlineTickRange(5, 150)).toEqual({
      tickIndex: 5,
      start: 31,
      end: 37,
    });
  });

  it("maps every active prompt index to its enclosing tick across boundary counts", () => {
    for (const totalPrompts of [25, 40, 150, 500]) {
      for (let promptIndex = 0; promptIndex < totalPrompts; promptIndex += 1) {
        const tickIndex = resolveActiveChatOutlineTick(promptIndex, totalPrompts);
        expect(tickIndex).not.toBeNull();
        const range = resolveChatOutlineTickRange(tickIndex!, totalPrompts);
        expect(promptIndex).toBeGreaterThanOrEqual(range.start);
        expect(promptIndex).toBeLessThan(range.end);
      }
    }

    expect(resolveActiveChatOutlineTick(-1, 150)).toBeNull();
    expect(resolveActiveChatOutlineTick(150, 150)).toBeNull();
    expect(resolveActiveChatOutlineTick(0, 0)).toBeNull();
  });

  it("picks a deterministic representative prompt inside each tick range", () => {
    expect(resolveTickRepresentativePromptIndex(0, 150)).toBe(0);
    expect(resolveTickRepresentativePromptIndex(23, 150)).toBe(149);
    expect(resolveTickRepresentativePromptIndex(5, 150)).toBe(33);
    expect(resolveTickRepresentativePromptIndex(0, 0)).toBeNull();

    for (let tickIndex = 0; tickIndex < CHAT_OUTLINE_MAX_TICKS; tickIndex += 1) {
      const range = resolveChatOutlineTickRange(tickIndex, 150);
      const rep = resolveTickRepresentativePromptIndex(tickIndex, 150)!;
      expect(rep).toBeGreaterThanOrEqual(range.start);
      expect(rep).toBeLessThan(range.end);
    }
  });
});

describe("outline list centering, clamping, and windowing", () => {
  it("centers the hovered tick range inside the 11-row window and clamps at both ends", () => {
    const range5 = resolveChatOutlineTickRange(5, 150);
    expect(resolveOutlineListCenterIndex(range5)).toBe(33.5);
    expect(
      computeOutlineListScrollTop({
        targetPromptIndex: resolveOutlineListCenterIndex(range5),
        promptCount: 150,
      }),
    ).toBe(29 * 28);

    expect(
      computeOutlineListScrollTop({
        targetPromptIndex: 0,
        promptCount: 150,
      }),
    ).toBe(0);

    expect(
      computeOutlineListScrollTop({
        targetPromptIndex: 149,
        promptCount: 150,
      }),
    ).toBe((150 - 11) * 28);

    // Short pane (listHeight = 224): maxScrollTop keeps the final prompt completely in view.
    expect(
      computeOutlineListScrollTop({
        targetPromptIndex: 149,
        promptCount: 150,
        listHeight: 224,
      }),
    ).toBe(150 * 28 + 8 - 224);
  });

  it("normalizes wheel deltaY across pixel, line, and page deltaModes", () => {
    expect(resolveWheelScrollDeltaY({ deltaY: 42, deltaMode: 0 })).toBe(42);
    expect(resolveWheelScrollDeltaY({ deltaY: 3, deltaMode: 1 })).toBe(3 * 28);
    expect(resolveWheelScrollDeltaY({ deltaY: 1, deltaMode: 2, viewportHeight: 224 })).toBe(224);
  });

  it("treats touch taps as list-openers while letting mouse, trackpad, and keyboard jump", () => {
    expect(isTouchOutlinePress({ nativeEvent: { pointerType: "touch", detail: 1 } }, true)).toBe(
      true,
    );
    expect(isTouchOutlinePress({ nativeEvent: { pointerType: "mouse", detail: 1 } }, false)).toBe(
      false,
    );
    expect(isTouchOutlinePress({ nativeEvent: { pointerType: "", detail: 1 } }, false)).toBe(true);
    expect(isTouchOutlinePress({ nativeEvent: { pointerType: "", detail: 0 } }, false)).toBe(false);
    expect(isTouchOutlinePress({ nativeEvent: { pointerType: "", detail: 1 } }, true)).toBe(false);
  });

  it("positions the popover 4px past the rail and clamps 8px inside the chat viewport", () => {
    expect(
      computeOutlineListPopoverPosition({
        railRect: { right: 44, top: 204, height: 192 },
        viewportRect: { top: 0, bottom: 600, right: 1000 },
      }),
    ).toEqual({
      left: 48,
      top: 142,
      height: 316,
    });

    // Near top edge: clamps to top + 8
    expect(
      computeOutlineListPopoverPosition({
        railRect: { right: 44, top: 20, height: 192 },
        viewportRect: { top: 0, bottom: 600, right: 1000 },
      }).top,
    ).toBe(8);

    // Near bottom edge: clamps to bottom - height - 8
    expect(
      computeOutlineListPopoverPosition({
        railRect: { right: 44, top: 480, height: 192 },
        viewportRect: { top: 100, bottom: 600, right: 1000 },
      }),
    ).toEqual({
      left: 48,
      top: 600 - 316 - 8,
      height: 316,
    });

    // Split right pane: keeps left relative to the right pane's rail
    expect(
      computeOutlineListPopoverPosition({
        railRect: { right: 700, top: 204, height: 192 },
        viewportRect: { top: 0, bottom: 600, right: 1576 },
      }).left,
    ).toBe(704);
  });

  it("windows 500+ prompts to a small slice covering the viewport plus overscan", () => {
    const slice = computeOutlineListVirtualSlice({
      scrollTop: 29 * 28,
      viewportHeight: 316,
      itemCount: 500,
    });
    expect(slice.totalHeight).toBe(500 * 28);
    expect(slice.startIndex).toBeLessThanOrEqual(28);
    expect(slice.endIndex).toBeGreaterThanOrEqual(41);
    expect(slice.endIndex - slice.startIndex).toBeLessThan(30);
  });
});
