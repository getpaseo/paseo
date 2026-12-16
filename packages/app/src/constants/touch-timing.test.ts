import { describe, expect, it } from "vitest";
import { resolveTouchTiming } from "./touch-timing";
import * as gpuiTouchTiming from "./touch-timing.gpui";

describe("touch timing per target", () => {
  it("enables touch timing and haptics only on mobile touch platforms, not on web, Electron, or GPUI", () => {
    expect(resolveTouchTiming({ isNative: true })).toEqual({
      supportsTouchHaptics: true,
      usesTouchLongPressHold: true,
      commitsPressOnPointerDown: false,
    });
    expect(resolveTouchTiming({ isNative: false })).toEqual({
      supportsTouchHaptics: false,
      usesTouchLongPressHold: false,
      commitsPressOnPointerDown: true,
    });
    expect({
      supportsTouchHaptics: gpuiTouchTiming.supportsTouchHaptics,
      usesTouchLongPressHold: gpuiTouchTiming.usesTouchLongPressHold,
      commitsPressOnPointerDown: gpuiTouchTiming.commitsPressOnPointerDown,
    }).toEqual({
      supportsTouchHaptics: false,
      usesTouchLongPressHold: false,
      commitsPressOnPointerDown: true,
    });
    expect("resolveTouchTiming" in gpuiTouchTiming).toBe(false);
  });
});
