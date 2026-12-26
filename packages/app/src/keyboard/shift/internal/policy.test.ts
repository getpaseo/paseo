import { describe, expect, it } from "vitest";
import {
  shouldDriveRawKeyboardLift,
  shouldReconcileHiddenKeyboardEnd,
  resolveInsetKeyboardShift,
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

describe("resolveRawKeyboardHeight", () => {
  const raw = (rawKeyboardHeight: number, keyboardProgress: number, isIos = true) =>
    resolveRawKeyboardHeight({ rawKeyboardHeight, keyboardProgress, isIos, iosMinHeight: 120 });

  it("preserves full raw keyboard height without subtracting bottomInset", () => {
    expect(raw(305, 1, true)).toBe(305);
    expect(raw(320, 0.5, false)).toBe(320);
  });

  it("filters closed frames, non-positive heights, and small iOS accessory bars", () => {
    expect(raw(305, 0, true)).toBe(0);
    expect(raw(0, 1, false)).toBe(0);
    expect(raw(80, 1, true)).toBe(0);
    expect(raw(80, 1, false)).toBe(80);
    expect(resolveInsetKeyboardShift(0, 24)).toBe(0);
    expect(resolveInsetKeyboardShift(305, 24)).toBe(281);
  });
});

describe("shouldDriveRawKeyboardLift", () => {
  it("suppresses the iOS native driver for filtered accessory bars and keeps it active through dismissal", () => {
    // 44pt accessory bar filters to reservedRawHeight = 0 -> never drives lift.
    const accessoryReserved = reserveKeyboardLayoutShift({
      current: 0,
      target: resolveRawKeyboardHeight({
        rawKeyboardHeight: 44,
        keyboardProgress: 1,
        isIos: true,
        iosMinHeight: 120,
      }),
      phase: "start",
    });
    expect(
      shouldDriveRawKeyboardLift({ enabled: true, reservedRawHeight: accessoryReserved }),
    ).toBe(false);

    // Real 305pt keyboard: reserved through open and closing start, released only on end.
    const openReserved = reserveKeyboardLayoutShift({ current: 0, target: 305, phase: "start" });
    expect(shouldDriveRawKeyboardLift({ enabled: true, reservedRawHeight: openReserved })).toBe(
      true,
    );
    expect(shouldDriveRawKeyboardLift({ enabled: false, reservedRawHeight: openReserved })).toBe(
      false,
    );
    const closingReserved = reserveKeyboardLayoutShift({
      current: openReserved,
      target: 0,
      phase: "start",
    });
    expect(shouldDriveRawKeyboardLift({ enabled: true, reservedRawHeight: closingReserved })).toBe(
      true,
    );
    const closedReserved = reserveKeyboardLayoutShift({
      current: closingReserved,
      target: 0,
      phase: "end",
    });
    expect(shouldDriveRawKeyboardLift({ enabled: true, reservedRawHeight: closedReserved })).toBe(
      false,
    );
  });
});

describe("resolveRawKeyboardLift", () => {
  const lift = (
    rawKeyboardHeight: number,
    bottomClearance: number,
    keyboardGap: number,
    enabled = true,
  ) => resolveRawKeyboardLift({ rawKeyboardHeight, enabled, bottomClearance, keyboardGap });

  it("keeps resting and disabled views at 0 lift", () => {
    expect(lift(0, 34, 12, true)).toBe(0);
    expect(lift(305, 34, 12, false)).toBe(0);
  });

  it("lifts a vertical bar anchored 34pt above window bottom to clear raw keyboard height", () => {
    // Folded portrait iPhone Duo: window 678, bar bottom 644 (clearance 34), keyboard 305 -> top 373.
    expect(644 - lift(305, 34, 0)).toBe(373);
    expect(644 - lift(305, 34, 12)).toBe(361);
  });

  it("waits until keyboard plus gap reaches bottomClearance and ramps smoothly when gap exceeds clearance", () => {
    expect(lift(20, 34, 12)).toBe(0);
    expect(lift(22, 34, 12)).toBe(0);
    expect(lift(23, 34, 12)).toBe(1);
    expect(lift(0, 4, 12)).toBe(0);
    expect(lift(4, 4, 12)).toBe(8);
    expect(4 + lift(305, 4, 12) - 305).toBe(12);
  });
});
