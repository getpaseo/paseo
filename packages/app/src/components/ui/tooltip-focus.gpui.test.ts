import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ restoring: false }));

vi.mock("@/keyboard", () => ({
  isRestoringOverlayFocus: () => state.restoring,
}));

vi.mock("./focus-origin", async () => await import("./focus-origin.gpui"));

import { shouldOpenTooltipOnFocus } from "./tooltip-focus.gpui";

describe("tooltip-focus (GPUI)", () => {
  beforeEach(() => {
    state.restoring = false;
  });

  it("opens on focusVisible keyboard focus and ignores pointer clicks and restored overlay focus", () => {
    expect(shouldOpenTooltipOnFocus({ nativeEvent: { focusVisible: true } }, false)).toBe(true);
    expect(shouldOpenTooltipOnFocus({ nativeEvent: { focusVisible: false } }, false)).toBe(false);

    state.restoring = true;
    expect(shouldOpenTooltipOnFocus({ nativeEvent: { focusVisible: true } }, false)).toBe(false);
  });
});
