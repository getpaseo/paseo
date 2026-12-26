import { describe, expect, it } from "vitest";
import { resolveKeyboardLift } from "@/keyboard/shift/internal/policy";
import {
  resolveCenteredClearance,
  resolveComposerBottomPlacement,
  resolveDockKeyboardTranslation,
  resolveInlineComposerCapacity,
  resolveComposerCapacity,
  updateComposerCapacity,
} from "./capacity";

describe("composer bottom placement", () => {
  const keyboardHeight = 264;
  /** Keyboard top minus composer bottom, both measured up from the window bottom. */
  function keyboardGapAbove(safeAreaBottom: number): number {
    const placement = resolveComposerBottomPlacement({ safeAreaBottom, contentSpacing: 16 });
    const shift = keyboardHeight - safeAreaBottom;
    const lift = shift + Math.min(placement.keyboardGap, shift);
    return placement.restingPadding + lift - keyboardHeight;
  }

  it("rests at the bottom clearance without stacking a second gutter", () => {
    expect(resolveComposerBottomPlacement({ safeAreaBottom: 34, contentSpacing: 16 })).toEqual({
      restingPadding: 34,
      keyboardGap: 16,
    });
    expect(
      resolveComposerBottomPlacement({ safeAreaBottom: 24, contentSpacing: 16 }).restingPadding,
    ).toBe(24);
  });

  it.each([0, 20, 34])("never rests closer to the edge than the content spacing (%s)", (inset) => {
    expect(
      resolveComposerBottomPlacement({ safeAreaBottom: inset, contentSpacing: 16 }).restingPadding,
    ).toBe(Math.max(inset, 16));
  });

  it("keeps a measured zero clearance at the content spacing", () => {
    expect(resolveComposerBottomPlacement({ safeAreaBottom: 0, contentSpacing: 16 })).toEqual({
      restingPadding: 16,
      keyboardGap: 0,
    });
  });

  it.each([0, 20, 24, 34])("keeps the content spacing above the keyboard (%s)", (inset) => {
    expect(keyboardGapAbove(inset)).toBe(16);
  });

  it("reserves the gap's extra rise out of the docked composer's capacity", () => {
    const viewport = { height: 582, bottomInset: 0, safeAreaBottom: 34, centered: false };
    const closed = resolveComposerCapacity({ ...viewport, keyboardShift: 0, keyboardGap: 16 });
    const open = resolveComposerCapacity({ ...viewport, keyboardShift: 230, keyboardGap: 16 });
    expect(closed).toBe(577);
    expect(open).toBe(331);
  });
});

describe("composer viewport", () => {
  it("caps the complete compact composer at sixty percent of keyboard-reserved space", () => {
    const open = updateComposerCapacity(undefined, {
      height: 582,
      bottomInset: 24,
      safeAreaBottom: 0,
      keyboardGap: 0,
      centered: false,
      keyboardShift: 308,
    });
    expect(resolveInlineComposerCapacity(open.capacity, true)).toBe(147);
    expect(resolveInlineComposerCapacity(open.capacity, false)).toBe(245);
    expect(resolveInlineComposerCapacity(undefined, true)).toBeUndefined();
  });
  it("preserves the editing capacity when the keyboard closes", () => {
    const viewport = {
      height: 582,
      bottomInset: 24,
      safeAreaBottom: 0,
      keyboardGap: 0,
      centered: false,
    };
    const open = updateComposerCapacity(undefined, { ...viewport, keyboardShift: 308 });
    const closed = updateComposerCapacity(open, { ...viewport, keyboardShift: 0 });
    expect(open.capacity).toBe(245);
    expect(closed.capacity).toBe(open.capacity);
    expect(updateComposerCapacity(closed, { ...viewport, keyboardShift: 250 }).capacity).toBe(303);
  });

  it("remeasures the viewport without forgetting the keyboard reservation", () => {
    const open = updateComposerCapacity(undefined, {
      height: 582,
      bottomInset: 24,
      safeAreaBottom: 0,
      keyboardGap: 0,
      centered: false,
      keyboardShift: 308,
    });
    expect(
      updateComposerCapacity(open, {
        height: 650,
        bottomInset: 24,
        safeAreaBottom: 0,
        keyboardGap: 0,
        centered: false,
        keyboardShift: 0,
      }).capacity,
    ).toBe(313);
    expect(
      updateComposerCapacity(open, {
        height: 0,
        bottomInset: 24,
        safeAreaBottom: 0,
        keyboardGap: 0,
        centered: false,
        keyboardShift: 0,
      }),
    ).toEqual(open);
  });
  it("leaves five points below the header for a bottom-anchored composer", () => {
    const height = resolveComposerCapacity({
      height: 582,
      bottomInset: 24,
      safeAreaBottom: 0,
      keyboardShift: 308,
      keyboardGap: 0,
      centered: false,
    });
    expect(height).toBe(245);
    expect(582 - 24 - 308 - height).toBe(5);
  });

  it("keeps a centered tablet form below the header once the keyboard reaches it", () => {
    const viewport = 1000;
    const bottomInset = 80;
    const keyboardShift = 300;
    const height = resolveComposerCapacity({
      height: viewport,
      bottomInset,
      safeAreaBottom: 0,
      keyboardShift,
      keyboardGap: 0,
      centered: true,
    });
    expect(height).toBe(695);
    const restingTop = (viewport - bottomInset - height) / 2;
    const bottomClearance = resolveCenteredClearance({
      viewportHeight: viewport,
      safeAreaBottom: 0,
      formBottom: restingTop + height,
    });
    expect(restingTop - Math.max(0, keyboardShift - bottomClearance)).toBe(5);
  });

  it("leaves a centered form room to edit on a short foldable viewport", () => {
    expect(
      resolveComposerCapacity({
        height: 725,
        bottomInset: 72,
        safeAreaBottom: 0,
        keyboardShift: 313,
        keyboardGap: 0,
        centered: true,
      }),
    ).toBe(407);
  });

  it("rests a centered form on the keyboard above the bottom safe area", () => {
    // The keyboard shift excludes the safe area that the keyboard also covers.
    const geometry = {
      height: 660,
      bottomInset: 60,
      safeAreaBottom: 32,
      keyboardShift: 288,
      keyboardGap: 0,
      centered: true,
    };
    const height = resolveComposerCapacity(geometry);
    const restingTop = (geometry.height - geometry.bottomInset - height) / 2;
    const formBottom = restingTop + height;
    const clearance = resolveCenteredClearance({
      viewportHeight: geometry.height,
      safeAreaBottom: geometry.safeAreaBottom,
      formBottom,
    });
    const translation = Math.max(0, geometry.keyboardShift - clearance);
    const keyboardTop = geometry.height - geometry.safeAreaBottom - geometry.keyboardShift;
    expect(formBottom - translation).toBe(keyboardTop);
    expect(restingTop - translation).toBe(5);
  });

  it("uses the measured viewport before the first keyboard opening", () => {
    expect(
      resolveComposerCapacity({
        height: 582,
        bottomInset: 24,
        safeAreaBottom: 0,
        keyboardShift: 0,
        keyboardGap: 0,
        centered: false,
      }),
    ).toBe(553);
    expect(
      resolveComposerCapacity({
        height: 300,
        bottomInset: 0,
        safeAreaBottom: 0,
        keyboardShift: 200,
        keyboardGap: 0,
        centered: false,
      }),
    ).toBe(95);
  });

  it("recomputes capacity when centered flips while preserving the keyboard reservation", () => {
    const centeredOpen = updateComposerCapacity(undefined, {
      height: 669,
      bottomInset: 72,
      safeAreaBottom: 34,
      keyboardGap: 0,
      centered: true,
      keyboardShift: 260,
    });
    expect(centeredOpen.capacity).toBe(370);

    const foldedInline = updateComposerCapacity(centeredOpen, {
      height: 678,
      bottomInset: 0,
      safeAreaBottom: 34,
      keyboardGap: 16,
      centered: false,
      keyboardShift: 0,
    });
    expect(foldedInline.keyboardReserve).toBe(260);
    expect(foldedInline.capacity).toBe(397);

    const unfoldedCentered = updateComposerCapacity(foldedInline, {
      height: 669,
      bottomInset: 72,
      safeAreaBottom: 34,
      keyboardGap: 0,
      centered: true,
      keyboardShift: 0,
    });
    expect(unfoldedCentered.keyboardReserve).toBe(260);
    expect(unfoldedCentered.capacity).toBe(370);
  });
});

describe("dock keyboard translation", () => {
  it("lifts content and composer together by centered clearance in centered mode", () => {
    const translation = resolveDockKeyboardTranslation({
      centered: true,
      fullscreen: false,
      centeredClearance: 140,
      inlineKeyboardGap: 16,
    });
    expect(translation.content).toEqual(translation.composer);
    expect(translation.composer).toEqual({
      enabled: true,
      bottomClearance: 140,
      keyboardGap: 0,
    });
    expect(resolveKeyboardLift({ shift: 120, ...translation.composer })).toBe(0);
    expect(resolveKeyboardLift({ shift: 260, ...translation.composer })).toBe(120);
    expect(resolveKeyboardLift({ shift: 260, ...translation.content })).toBe(120);
  });

  it("disables both translate views for centered fullscreen", () => {
    const translation = resolveDockKeyboardTranslation({
      centered: true,
      fullscreen: true,
      centeredClearance: 140,
      inlineKeyboardGap: 16,
    });
    expect(translation.content.enabled).toBe(false);
    expect(translation.composer.enabled).toBe(false);
    expect(resolveKeyboardLift({ shift: 260, ...translation.content })).toBe(0);
    expect(resolveKeyboardLift({ shift: 260, ...translation.composer })).toBe(0);
  });

  it("keeps the conversation lifted while disabling composer lift in inline fullscreen", () => {
    const inline = resolveDockKeyboardTranslation({
      centered: false,
      fullscreen: false,
      centeredClearance: 140,
      inlineKeyboardGap: 16,
    });
    expect(inline.content).toEqual({ enabled: true, bottomClearance: 0, keyboardGap: 16 });
    expect(inline.composer).toEqual({ enabled: true, bottomClearance: 0, keyboardGap: 16 });
    expect(resolveKeyboardLift({ shift: 260, ...inline.content })).toBe(276);
    expect(resolveKeyboardLift({ shift: 260, ...inline.composer })).toBe(276);

    const inlineFullscreen = resolveDockKeyboardTranslation({
      centered: false,
      fullscreen: true,
      centeredClearance: 140,
      inlineKeyboardGap: 16,
    });
    expect(inlineFullscreen.content).toEqual({
      enabled: true,
      bottomClearance: 0,
      keyboardGap: 16,
    });
    expect(inlineFullscreen.composer).toEqual({
      enabled: false,
      bottomClearance: 0,
      keyboardGap: 16,
    });
    expect(resolveKeyboardLift({ shift: 260, ...inlineFullscreen.content })).toBe(276);
    expect(resolveKeyboardLift({ shift: 260, ...inlineFullscreen.composer })).toBe(0);
  });
});
