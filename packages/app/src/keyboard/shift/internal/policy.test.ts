import { describe, expect, it } from "vitest";
import {
  shouldReconcileHiddenKeyboardEnd,
  resolveKeyboardLift,
  resolveKeyboardShift,
  resolveRawKeyboardHeight,
  resolveRawKeyboardLift,
  reserveKeyboardLayoutShift,
} from "./policy";

describe("keyboard layout reservation", () => {
  it("reserves the opening destination before motion and releases it only after closing", () => {
    const opened = reserveKeyboardLayoutShift({ current: 0, target: 308, phase: "start" });
    expect(opened).toBe(308);
    const closing = reserveKeyboardLayoutShift({ current: opened, target: 0, phase: "start" });
    expect(closing).toBe(308);
    expect(reserveKeyboardLayoutShift({ current: closing, target: 0, phase: "end" })).toBe(0);
  });

  it("keeps enough space when a resize or reversal interrupts keyboard motion", () => {
    const resizing = reserveKeyboardLayoutShift({ current: 308, target: 250, phase: "start" });
    expect(resizing).toBe(308);
    const reversing = reserveKeyboardLayoutShift({
      current: resizing,
      target: 340,
      phase: "start",
    });
    expect(reversing).toBe(340);
    expect(reserveKeyboardLayoutShift({ current: reversing, target: 340, phase: "end" })).toBe(340);
  });
});

describe("resolveKeyboardShift", () => {
  it.each([0, -1])(
    "ignores a rotation report with height %s and progress one",
    (rawKeyboardHeight) => {
      expect(
        resolveKeyboardShift({
          rawKeyboardHeight,
          keyboardProgress: 1,
          bottomInset: 24,
          isIos: true,
          iosMinHeight: 120,
        }),
      ).toBe(0);
    },
  );

  it("keeps the existing open-keyboard offset behavior", () => {
    expect(
      resolveKeyboardShift({
        rawKeyboardHeight: 320,
        keyboardProgress: 1,
        bottomInset: 24,
        isIos: false,
        iosMinHeight: 120,
      }),
    ).toBe(296);
  });

  it("treats progress zero as closed even when Android reports a stale height", () => {
    expect(
      resolveKeyboardShift({
        rawKeyboardHeight: 320,
        keyboardProgress: 0,
        bottomInset: 24,
        isIos: false,
        iosMinHeight: 120,
      }),
    ).toBe(0);
  });

  it("still ignores small iOS accessory bar reports", () => {
    expect(
      resolveKeyboardShift({
        rawKeyboardHeight: 80,
        keyboardProgress: 1,
        bottomInset: 0,
        isIos: true,
        iosMinHeight: 120,
      }),
    ).toBe(0);
  });
});

describe("resolveKeyboardLift", () => {
  it("lifts a docked view by the whole shift", () => {
    expect(
      resolveKeyboardLift({ shift: 302, enabled: true, bottomClearance: 0, keyboardGap: 0 }),
    ).toBe(302);
  });

  it("lets the keyboard fill a centered form's clearance before lifting it", () => {
    expect(
      resolveKeyboardLift({ shift: 403, enabled: true, bottomClearance: 267, keyboardGap: 0 }),
    ).toBe(136);
    expect(
      resolveKeyboardLift({ shift: 403, enabled: true, bottomClearance: 455, keyboardGap: 0 }),
    ).toBe(0);
  });

  it("rises a docked composer's gap beyond the keyboard overlap, never at rest", () => {
    const docked = { enabled: true, bottomClearance: 0, keyboardGap: 16 };
    expect(resolveKeyboardLift({ ...docked, shift: 0 })).toBe(0);
    expect(resolveKeyboardLift({ ...docked, shift: 8 })).toBe(16);
    expect(resolveKeyboardLift({ ...docked, shift: 276 })).toBe(292);
  });

  it("measures the shift from the window's bottom clearance, not the rectangular inset", () => {
    // iPhone Duo outer screen: the bar guide rests 24pt up where safeAreaInsets reports 34.
    const shift = resolveKeyboardShift({
      rawKeyboardHeight: 300,
      keyboardProgress: 1,
      bottomInset: 24,
      isIos: true,
      iosMinHeight: 120,
    });
    expect(shift).toBe(276);
    const lift = resolveKeyboardLift({ shift, enabled: true, bottomClearance: 0, keyboardGap: 16 });
    const restingComposerBottom = 24;
    expect(restingComposerBottom + lift - 300).toBe(16);
  });

  it("keeps a disabled view in place", () => {
    expect(
      resolveKeyboardLift({ shift: 302, enabled: false, bottomClearance: 0, keyboardGap: 0 }),
    ).toBe(0);
  });
});

describe("resolveRawKeyboardHeight", () => {
  it("returns raw keyboard height without subtracting bottom safe-area inset", () => {
    expect(
      resolveRawKeyboardHeight({
        rawKeyboardHeight: 305,
        keyboardProgress: 1,
        isIos: true,
        iosMinHeight: 120,
      }),
    ).toBe(305);
  });

  it("ignores progress zero and small iOS accessory bars", () => {
    expect(
      resolveRawKeyboardHeight({
        rawKeyboardHeight: 305,
        keyboardProgress: 0,
        isIos: true,
        iosMinHeight: 120,
      }),
    ).toBe(0);
    expect(
      resolveRawKeyboardHeight({
        rawKeyboardHeight: 80,
        keyboardProgress: 1,
        isIos: true,
        iosMinHeight: 120,
      }),
    ).toBe(0);
  });
});

describe("resolveRawKeyboardLift", () => {
  it("lifts folded portrait vertical bar bottom groups cleanly above the keyboard without colliding with navigation", () => {
    // Folded portrait: windowHeight 678, bar y=174 h=470 -> barBottom 644 -> bottomMargin 34.
    // Open menu (48) + gap (12) + 3-action capsule (128) = 188 -> maxLift = 470 - 188 = 282.
    const base = { enabled: true, bottomMargin: 34, keyboardGap: 12, maxLift: 282 };
    expect(resolveRawKeyboardLift({ ...base, rawKeyboardHeight: 0 })).toBe(0);
    // Keyboard still below bar's gap clearance (34 - 12 = 22) -> stays put.
    expect(resolveRawKeyboardLift({ ...base, rawKeyboardHeight: 15 })).toBe(0);
    // Mid-animation: exact 12pt gap above keyboard.
    expect(resolveRawKeyboardLift({ ...base, rawKeyboardHeight: 200 })).toBe(178);
    // Settled folded portrait keyboard (305pt -> keyboardTop 373): clamps to maxLift 282
    // so capsule lands at y 234..362 (12pt below Open menu at 174..222, 11pt above keyboard).
    expect(resolveRawKeyboardLift({ ...base, rawKeyboardHeight: 305 })).toBe(282);
    expect(resolveRawKeyboardLift({ ...base, enabled: false, rawKeyboardHeight: 305 })).toBe(0);
  });
});

describe("shouldReconcileHiddenKeyboardEnd", () => {
  it("closes stale iOS keyboard state without letting a late visible end resurrect it", () => {
    expect(
      shouldReconcileHiddenKeyboardEnd({
        height: 0,
        progress: 0,
      }),
    ).toBe(true);
    expect(
      shouldReconcileHiddenKeyboardEnd({
        height: 320,
        progress: 1,
      }),
    ).toBe(false);
  });
});
