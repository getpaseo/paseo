import { describe, expect, it } from "vitest";
import { createHasFocusedTextInput, type MeasuredTextInput } from "./focused-text-input.gpui";

function fakeInput(size: { width: number; height: number } | "unmounted"): MeasuredTextInput {
  return {
    measureInWindow(callback) {
      if (size === "unmounted") return;
      callback(0, 0, size.width, size.height);
    },
  };
}

describe("GPUI focused text input", () => {
  it("reports true for a registered native text input", () => {
    const hasFocused = createHasFocusedTextInput({
      hasRegisteredFocusedTextInput: () => true,
      currentlyFocusedInput: () => null,
    });

    expect(hasFocused()).toBe(true);
  });

  it("reports false when no text input is focused", () => {
    const hasFocused = createHasFocusedTextInput({
      hasRegisteredFocusedTextInput: () => false,
      currentlyFocusedInput: () => null,
    });

    expect(hasFocused()).toBe(false);
  });

  it("reports true only when the focused input measures with positive size", () => {
    const visible = createHasFocusedTextInput({
      hasRegisteredFocusedTextInput: () => false,
      currentlyFocusedInput: () => fakeInput({ width: 240, height: 32 }),
    });
    const zeroWidth = createHasFocusedTextInput({
      hasRegisteredFocusedTextInput: () => false,
      currentlyFocusedInput: () => fakeInput({ width: 0, height: 32 }),
    });
    const zeroHeight = createHasFocusedTextInput({
      hasRegisteredFocusedTextInput: () => false,
      currentlyFocusedInput: () => fakeInput({ width: 240, height: 0 }),
    });

    expect(visible()).toBe(true);
    expect(zeroWidth()).toBe(false);
    expect(zeroHeight()).toBe(false);
  });

  it("reports false when an unmounted focused input does not invoke measureInWindow", () => {
    const hasFocused = createHasFocusedTextInput({
      hasRegisteredFocusedTextInput: () => false,
      currentlyFocusedInput: () => fakeInput("unmounted"),
    });

    expect(hasFocused()).toBe(false);
  });
});
