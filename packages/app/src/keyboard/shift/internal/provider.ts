import { createElement, useEffect, useMemo, useState, type ReactNode } from "react";
import { Platform } from "react-native";
import type { ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  useGenericKeyboardHandler,
  useReanimatedKeyboardAnimation,
} from "react-native-keyboard-controller";
import {
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import {
  DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
  resolveKeyboardShift,
  resolveRawKeyboardHeight,
  reserveKeyboardLayoutShift,
  shouldReconcileHiddenKeyboardEnd,
} from "./policy";
import {
  KeyboardShiftContext,
  KeyboardTargetRawHeightContext,
  KeyboardTargetShiftContext,
  useKeyboardShift,
} from "./context";

type KeyboardShiftMode = "translate" | "padding";

export function KeyboardShiftProvider({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const { height: keyboardHeight, progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const bottomInset = useSharedValue(insets.bottom);
  const isIos = Platform.OS === "ios";
  const isMoving = useSharedValue(false);
  const layoutShift = useSharedValue(0);
  const [targetShift, setTargetShift] = useState(0);
  const [targetRawKeyboardHeight, setTargetRawKeyboardHeight] = useState(0);
  useEffect(() => {
    bottomInset.value = insets.bottom;
  }, [bottomInset, insets.bottom]);

  const rawKeyboardHeight = useDerivedValue(() => {
    "worklet";
    return resolveRawKeyboardHeight({
      rawKeyboardHeight: Math.abs(keyboardHeight.value),
      keyboardProgress: keyboardProgress.value,
      isIos,
      iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
    });
  });

  const shift = useDerivedValue(() => {
    "worklet";
    return resolveKeyboardShift({
      rawKeyboardHeight: Math.abs(keyboardHeight.value),
      keyboardProgress: keyboardProgress.value,
      bottomInset: bottomInset.value,
      isIos,
      iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
    });
  });

  useGenericKeyboardHandler(
    {
      onStart: (event) => {
        "worklet";
        const rawTarget = resolveRawKeyboardHeight({
          rawKeyboardHeight: event.height,
          keyboardProgress: event.height > 0 ? 1 : 0,
          isIos,
          iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
        });
        const target = resolveKeyboardShift({
          rawKeyboardHeight: event.height,
          keyboardProgress: event.height > 0 ? 1 : 0,
          bottomInset: bottomInset.value,
          isIos,
          iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
        });
        layoutShift.value = reserveKeyboardLayoutShift({
          current: layoutShift.value,
          target,
          phase: "start",
        });
        isMoving.value = true;
        scheduleOnRN(setTargetShift, target);
        scheduleOnRN(setTargetRawKeyboardHeight, rawTarget);
      },
      onEnd: (event) => {
        "worklet";
        const rawTarget = resolveRawKeyboardHeight({
          rawKeyboardHeight: event.height,
          keyboardProgress: event.progress,
          isIos,
          iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
        });
        const target = resolveKeyboardShift({
          rawKeyboardHeight: event.height,
          keyboardProgress: event.progress,
          bottomInset: bottomInset.value,
          isIos,
          iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
        });
        layoutShift.value = reserveKeyboardLayoutShift({
          current: layoutShift.value,
          target,
          phase: "end",
        });
        if (isIos && shouldReconcileHiddenKeyboardEnd(event)) {
          keyboardHeight.value = 0;
          keyboardProgress.value = 0;
        }
        isMoving.value = false;
        scheduleOnRN(setTargetShift, target);
        scheduleOnRN(setTargetRawKeyboardHeight, rawTarget);
      },
    },
    [bottomInset, isIos, isMoving, keyboardHeight, keyboardProgress, layoutShift],
  );

  const value = useMemo(
    () => ({
      shift,
      rawKeyboardHeight,
      layoutShift,
      isMoving,
      bottomInset,
    }),
    [bottomInset, isMoving, layoutShift, rawKeyboardHeight, shift],
  );

  return createElement(
    KeyboardShiftContext.Provider,
    { value },
    createElement(
      KeyboardTargetShiftContext.Provider,
      { value: targetShift },
      createElement(
        KeyboardTargetRawHeightContext.Provider,
        { value: targetRawKeyboardHeight },
        children,
      ),
    ),
  );
}

export function useKeyboardShiftStyle(input: { mode: KeyboardShiftMode; enabled?: boolean }): {
  shift: SharedValue<number>;
  style: ReturnType<typeof useAnimatedStyle<ViewStyle>>;
} {
  const { shift, bottomInset } = useKeyboardShift();
  const mode = input.mode;
  const enabled = input.enabled ?? true;

  const style = useAnimatedStyle<ViewStyle>(() => {
    "worklet";
    if (mode === "padding") {
      if (!enabled) {
        return { paddingBottom: 0 };
      }
      // Include safe-area bottom inset so content clears the home indicator even without a keyboard.
      return { paddingBottom: bottomInset.value + shift.value };
    }

    return { transform: [{ translateY: enabled ? -shift.value : 0 }] };
  }, [enabled, mode]);

  return { shift, style };
}
