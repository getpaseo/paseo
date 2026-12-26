import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Animated, Text } from "react-native";
import { makeMutable } from "react-native-reanimated";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyboardShiftContext, type KeyboardShiftContextValue } from "./context";
import { RawKeyboardTranslateView as AndroidRawKeyboardTranslateView } from "./raw-translate.android";
import { buildRawKeyboardTranslateY } from "./raw-translate.ios";

const ANDROID_RAW_HEIGHT = makeMutable(0);
const ANDROID_SHIFT_CONTEXT: KeyboardShiftContextValue = {
  shift: makeMutable(0),
  rawHeight: ANDROID_RAW_HEIGHT,
  layoutShift: makeMutable(0),
  isMoving: makeMutable(false),
  bottomInset: makeMutable(24),
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const readAnimated = (node: Animated.AnimatedNode) => {
  const val = (node as unknown as { __getValue: () => number }).__getValue();
  return val === 0 ? 0 : val;
};

describe("iOS and Android RawKeyboardTranslateView drivers", () => {
  it("evaluates the iOS Animated graph across clearance, gap, shortfall, and gated accessory bars", () => {
    const height = new Animated.Value(0);
    const enabled = new Animated.Value(0);
    const gated = Animated.multiply(buildRawKeyboardTranslateY(height, 34, 0), enabled);

    height.setValue(-44);
    expect(readAnimated(gated)).toBe(0);

    enabled.setValue(1);
    for (const [h, expected] of [
      [0, 0],
      [-34, 0],
      [-305, -271],
    ] as const) {
      height.setValue(h);
      expect(readAnimated(gated)).toBe(expected);
    }

    const withGap = buildRawKeyboardTranslateY(height, 34, 12);
    height.setValue(-22);
    expect(readAnimated(withGap)).toBe(0);
    height.setValue(-305);
    expect(readAnimated(withGap)).toBe(-283);

    const shortfall = buildRawKeyboardTranslateY(height, 4, 12);
    for (const [h, expected] of [
      [0, 0],
      [-4, -8],
      [-305, -313],
    ] as const) {
      height.setValue(h);
      expect(readAnimated(shortfall)).toBe(expected);
    }
  });

  it("drives Android Reanimated translateY from rawHeight without subtracting bottomInset", async () => {
    ANDROID_RAW_HEIGHT.value = 0;
    const renderView = (enabled: boolean) =>
      act(() =>
        root.render(
          <KeyboardShiftContext.Provider value={ANDROID_SHIFT_CONTEXT}>
            <AndroidRawKeyboardTranslateView
              enabled={enabled}
              bottomClearance={34}
              keyboardGap={0}
              testID="android-raw"
            >
              <Text>Bar</Text>
            </AndroidRawKeyboardTranslateView>
          </KeyboardShiftContext.Provider>,
        ),
      );

    renderView(true);
    const transform = () =>
      getComputedStyle(host.querySelector<HTMLElement>('[data-testid="android-raw"]')!).transform;
    expect(transform()).toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);

    act(() => {
      ANDROID_RAW_HEIGHT.value = 305;
    });
    await expect.poll(transform).toBe("matrix(1, 0, 0, 1, 0, -271)");

    renderView(false);
    await expect.poll(transform).toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);
    ANDROID_RAW_HEIGHT.value = 0;
  });
});
