import { describe, expect, it } from "vitest";
import { focusCameFromKeyboard } from "./focus-origin.gpui";
import { evaluateGpuiTooltipFocus } from "./tooltip-focus.gpui";

describe("tooltip-focus (GPUI)", () => {
  it("opens on focusVisible keyboard focus and ignores pointer clicks and restored overlay focus", () => {
    expect(
      evaluateGpuiTooltipFocus(
        { nativeEvent: { focusVisible: true } },
        { isRestoringOverlayFocus: () => false, focusCameFromKeyboard },
      ),
    ).toBe(true);

    expect(
      evaluateGpuiTooltipFocus(
        { nativeEvent: { focusVisible: false } },
        { isRestoringOverlayFocus: () => false, focusCameFromKeyboard },
      ),
    ).toBe(false);

    expect(
      evaluateGpuiTooltipFocus(
        { nativeEvent: { focusVisible: true } },
        { isRestoringOverlayFocus: () => true, focusCameFromKeyboard },
      ),
    ).toBe(false);
  });
});
