import { StyleSheet } from "react-native";
import { describe, expect, it } from "vitest";
import {
  FLOATING_CAPSULE_BUTTON_HIT_SLOP,
  FLOATING_CAPSULE_END_INSET,
  FLOATING_CAPSULE_PITCH,
  FLOATING_CAPSULE_VERTICAL_BUTTON_HIT_SLOP,
  FLOATING_CONTROL_CONTENT_SIZE,
} from "./floating-control";
import {
  iconButtonChromeFrameStyle,
  iconButtonChromeHitSlop,
  iconButtonChromeStyle,
  resolveIconButtonChromeSize,
} from "./icon-button-chrome";

describe("iconButtonChrome", () => {
  it("sizes floating buttons as a 40×40 circle with 3px vertical hitSlop inside the 46px capsule", () => {
    const frame = StyleSheet.flatten(iconButtonChromeFrameStyle("floating", true));
    expect(frame.width).toBe(FLOATING_CAPSULE_PITCH);
    expect(frame.height).toBe(FLOATING_CAPSULE_PITCH);
    expect(frame.width).toBe(frame.height);
    expect(frame.borderRadius).toBeGreaterThanOrEqual(FLOATING_CAPSULE_PITCH / 2);

    const pressed = StyleSheet.flatten(
      iconButtonChromeStyle({ size: "floating", compact: true, state: { pressed: true } }),
    );
    expect(pressed.width).toBe(40);
    expect(pressed.height).toBe(40);
    expect(pressed.backgroundColor).toBeTruthy();

    const hitSlop = iconButtonChromeHitSlop("floating");
    expect(hitSlop).toEqual(FLOATING_CAPSULE_BUTTON_HIT_SLOP);
    expect(hitSlop).toEqual({
      top: FLOATING_CAPSULE_END_INSET,
      bottom: FLOATING_CAPSULE_END_INSET,
    });
    expect(FLOATING_CAPSULE_PITCH + (hitSlop?.top ?? 0) + (hitSlop?.bottom ?? 0)).toBe(
      FLOATING_CONTROL_CONTENT_SIZE,
    );
  });

  it("keeps large and small icon buttons square and omits floating hitSlop", () => {
    for (const compact of [true, false]) {
      const large = StyleSheet.flatten(iconButtonChromeFrameStyle("large", compact));
      expect(large.width).toBe(large.height);
      const small = StyleSheet.flatten(iconButtonChromeFrameStyle("small", compact));
      expect(small.width).toBe(small.height);
    }
    expect(iconButtonChromeHitSlop("large")).toBeUndefined();
    expect(iconButtonChromeHitSlop("small")).toBeUndefined();
  });

  it("maps pill scope to floating 40x40 chrome and supplies horizontal/vertical capsule hitSlop", () => {
    expect(resolveIconButtonChromeSize("pill", "large")).toBe("floating");
    expect(resolveIconButtonChromeSize("pill", "small")).toBe("floating");
    expect(resolveIconButtonChromeSize("header-island", "small")).toBe("large");
    expect(resolveIconButtonChromeSize("default", "small")).toBe("small");

    const verticalHitSlop = iconButtonChromeHitSlop("floating", "vertical");
    expect(verticalHitSlop).toEqual(FLOATING_CAPSULE_VERTICAL_BUTTON_HIT_SLOP);
    expect(verticalHitSlop).toEqual({
      left: FLOATING_CAPSULE_END_INSET,
      right: FLOATING_CAPSULE_END_INSET,
    });
    expect(
      FLOATING_CAPSULE_PITCH + (verticalHitSlop?.left ?? 0) + (verticalHitSlop?.right ?? 0),
    ).toBe(FLOATING_CONTROL_CONTENT_SIZE);
  });

  it("suppresses hover and press highlights when disabled while keeping active state", () => {
    const enabledHovered = StyleSheet.flatten(
      iconButtonChromeStyle({ size: "small", disabled: false, state: { hovered: true } }),
    );
    const disabledHovered = StyleSheet.flatten(
      iconButtonChromeStyle({ size: "small", disabled: true, state: { hovered: true } }),
    );
    const disabledPressed = StyleSheet.flatten(
      iconButtonChromeStyle({ size: "small", disabled: true, state: { pressed: true } }),
    );
    const disabledActive = StyleSheet.flatten(
      iconButtonChromeStyle({ size: "small", disabled: true, state: { active: true } }),
    );

    expect(enabledHovered.backgroundColor).toBeTruthy();
    expect(disabledHovered.backgroundColor).toBeUndefined();
    expect(disabledPressed.backgroundColor).toBeUndefined();
    expect(disabledActive.backgroundColor).toBeTruthy();
  });
});
