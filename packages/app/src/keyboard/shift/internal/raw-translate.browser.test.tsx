import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Animated, Text } from "react-native";
import {
  KeyboardContext,
  type FocusedInputLayoutChangedEvent,
  type KeyboardAnimationContext,
} from "react-native-keyboard-controller";
import { makeMutable } from "react-native-reanimated";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KeyboardRawHeightProvider,
  KeyboardShiftContext,
  type KeyboardRawHeightState,
  type KeyboardShiftContextValue,
} from "./context";
import { RawKeyboardTranslateView as AndroidRawKeyboardTranslateView } from "./raw-translate.android";
import { RawKeyboardTranslateView as IosRawKeyboardTranslateView } from "./raw-translate.ios";

const NOOP = () => {};
const NESTED_NOOP = () => NOOP;
const IOS_HEIGHT = new Animated.Value(0);
const IOS_PROGRESS = new Animated.Value(0);
const IOS_KEYBOARD_CONTEXT: KeyboardAnimationContext = {
  enabled: true,
  animated: { progress: IOS_PROGRESS, height: IOS_HEIGHT },
  reanimated: { progress: makeMutable(0), height: makeMutable(0) },
  layout: makeMutable<FocusedInputLayoutChangedEvent | null>(null),
  update: () => Promise.resolve(),
  setKeyboardHandlers: NESTED_NOOP,
  setInputHandlers: NESTED_NOOP,
  setEnabled: NOOP,
};

const ANDROID_RAW_HEIGHT = makeMutable(0);
const ANDROID_SHIFT_CONTEXT: KeyboardShiftContextValue = {
  shift: makeMutable(0),
  rawHeight: ANDROID_RAW_HEIGHT,
  layoutShift: makeMutable(0),
  isMoving: makeMutable(false),
  bottomInset: makeMutable(24),
};

const CLOSED: KeyboardRawHeightState = { target: 0, reserved: 0 };
const OPEN: KeyboardRawHeightState = { target: 305, reserved: 305 };
const CLOSING: KeyboardRawHeightState = { target: 0, reserved: 305 };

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
  IOS_HEIGHT.setValue(0);
  IOS_PROGRESS.setValue(0);
  ANDROID_RAW_HEIGHT.value = 0;
  vi.unstubAllGlobals();
});

const transformOf = (id: string) =>
  getComputedStyle(host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!).transform;

describe("iOS and Android RawKeyboardTranslateView drivers", () => {
  it("gates filtered accessory bars and drives opening and closing transforms in iOS RawKeyboardTranslateView", async () => {
    const renderIos = (state: KeyboardRawHeightState, keyboardGap = 0) =>
      act(() =>
        root.render(
          <KeyboardContext.Provider value={IOS_KEYBOARD_CONTEXT}>
            <KeyboardRawHeightProvider value={state}>
              <IosRawKeyboardTranslateView
                enabled
                bottomClearance={34}
                keyboardGap={keyboardGap}
                testID="ios-raw"
              >
                <Text>Bar</Text>
              </IosRawKeyboardTranslateView>
            </KeyboardRawHeightProvider>
          </KeyboardContext.Provider>,
        ),
      );

    // Closed at rest.
    renderIos(CLOSED);
    expect(transformOf("ios-raw")).toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);

    // Filtered 44pt accessory bar (reserved=0): production gate keeps lift at 0.
    act(() => IOS_HEIGHT.setValue(-44));
    await expect.poll(() => transformOf("ios-raw")).toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);

    // Real 305pt keyboard opens: production gate enables lift to -271 (and -283 with 12pt gap).
    renderIos(OPEN);
    act(() => IOS_HEIGHT.setValue(-305));
    await expect.poll(() => transformOf("ios-raw")).toBe("matrix(1, 0, 0, 1, 0, -271)");

    renderIos(OPEN, 12);
    await expect.poll(() => transformOf("ios-raw")).toBe("matrix(1, 0, 0, 1, 0, -283)");

    // Mid-dismissal (target=0, reserved=305): gate stays active so native frames smoothly descend.
    renderIos(CLOSING, 0);
    act(() => IOS_HEIGHT.setValue(-150));
    await expect.poll(() => transformOf("ios-raw")).toBe("matrix(1, 0, 0, 1, 0, -116)");

    // Dismissed (target=0, reserved=0): settles at 0.
    act(() => IOS_HEIGHT.setValue(0));
    renderIos(CLOSED, 0);
    await expect.poll(() => transformOf("ios-raw")).toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);
  });

  it("drives Android Reanimated translateY from rawHeight without subtracting bottomInset", async () => {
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
    expect(transformOf("android-raw")).toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);

    act(() => {
      ANDROID_RAW_HEIGHT.value = 305;
    });
    await expect.poll(() => transformOf("android-raw")).toBe("matrix(1, 0, 0, 1, 0, -271)");

    renderView(false);
    await expect.poll(() => transformOf("android-raw")).toMatch(/matrix\(1, 0, 0, 1, 0, 0\)|none/);
  });
});
