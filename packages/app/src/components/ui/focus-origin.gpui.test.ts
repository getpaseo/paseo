import { describe, expect, it } from "vitest";
import { focusCameFromKeyboard } from "./focus-origin.gpui";

describe("focusCameFromKeyboard (GPUI)", () => {
  it("returns true only when nativeEvent.focusVisible is true", () => {
    expect(focusCameFromKeyboard({ nativeEvent: { target: 42, focusVisible: true } })).toBe(true);
    expect(focusCameFromKeyboard({ nativeEvent: { target: 42, focusVisible: false } })).toBe(false);
    expect(focusCameFromKeyboard({ nativeEvent: { target: 42 } })).toBe(false);
    expect(focusCameFromKeyboard({})).toBe(false);
    expect(focusCameFromKeyboard(null)).toBe(false);
    expect(focusCameFromKeyboard(undefined)).toBe(false);
    expect(focusCameFromKeyboard(42)).toBe(false);
  });
});
