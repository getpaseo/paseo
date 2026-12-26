import { createElement, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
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
  resolveInsetKeyboardShift,
  resolveRawKeyboardHeight,
  reserveKeyboardLayoutShift,
  shouldReconcileHiddenKeyboardEnd,
} from "./policy";
import {
  KeyboardRawHeightContext,
  KeyboardShiftContext,
  KeyboardTargetShiftContext,
  useKeyboardShift,
  type KeyboardRawHeightState,
} from "./context";

type KeyboardShiftMode = "translate" | "padding";

const CLOSED_RAW_HEIGHT_STATE: KeyboardRawHeightState = { target: 0, reserved: 0 };

export function KeyboardShiftProvider({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const { height: keyboardHeight, progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const bottomInset = useSharedValue(insets.bottom);
  const isIos = Platform.OS === "ios";
  const isMoving = useSharedValue(false);
  const layoutShift = useSharedValue(0);
  const reservedRawHeight = useSharedValue(0);
  const [targetShift, setTargetShift] = useState(0);
  const [rawHeightState, setRawHeightState] =
    useState<KeyboardRawHeightState>(CLOSED_RAW_HEIGHT_STATE);
  useEffect(() => {
    bottomInset.value = insets.bottom;
  }, [bottomInset, insets.bottom]);

  const rawHeight = useDerivedValue(() => {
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
    return resolveInsetKeyboardShift(rawHeight.value, bottomInset.value);
  });

  const publishRawHeightState = useCallback((target: number, reserved: number) => {
    setRawHeightState((prev) =>
      prev.target === target && prev.reserved === reserved ? prev : { target, reserved },
    );
  }, []);

  useGenericKeyboardHandler(
    {
      onStart: (event) => {
        "worklet";
        const targetRaw = resolveRawKeyboardHeight({
          rawKeyboardHeight: event.height,
          keyboardProgress: event.height > 0 ? 1 : 0,
          isIos,
          iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
        });
        const target = resolveInsetKeyboardShift(targetRaw, bottomInset.value);
        layoutShift.value = reserveKeyboardLayoutShift({
          current: layoutShift.value,
          target,
          phase: "start",
        });
        reservedRawHeight.value = reserveKeyboardLayoutShift({
          current: reservedRawHeight.value,
          target: targetRaw,
          phase: "start",
        });
        isMoving.value = true;
        scheduleOnRN(setTargetShift, target);
        scheduleOnRN(publishRawHeightState, targetRaw, reservedRawHeight.value);
      },
      onEnd: (event) => {
        "worklet";
        const targetRaw = resolveRawKeyboardHeight({
          rawKeyboardHeight: event.height,
          keyboardProgress: event.progress,
          isIos,
          iosMinHeight: DEFAULT_IOS_KEYBOARD_INSET_MIN_HEIGHT,
        });
        const target = resolveInsetKeyboardShift(targetRaw, bottomInset.value);
        layoutShift.value = reserveKeyboardLayoutShift({
          current: layoutShift.value,
          target,
          phase: "end",
        });
        reservedRawHeight.value = reserveKeyboardLayoutShift({
          current: reservedRawHeight.value,
          target: targetRaw,
          phase: "end",
        });
        if (isIos && shouldReconcileHiddenKeyboardEnd(event)) {
          keyboardHeight.value = 0;
          keyboardProgress.value = 0;
        }
        isMoving.value = false;
        scheduleOnRN(setTargetShift, target);
        scheduleOnRN(publishRawHeightState, targetRaw, reservedRawHeight.value);
      },
    },
    [
      bottomInset,
      isIos,
      isMoving,
      keyboardHeight,
      keyboardProgress,
      layoutShift,
      publishRawHeightState,
      reservedRawHeight,
    ],
  );

  const value = useMemo(
    () => ({
      shift,
      rawHeight,
      layoutShift,
      isMoving,
      bottomInset,
    }),
    [bottomInset, isMoving, layoutShift, rawHeight, shift],
  );

  return createElement(
    KeyboardShiftContext.Provider,
    { value },
    createElement(
      KeyboardTargetShiftContext.Provider,
      { value: targetShift },
      createElement(KeyboardRawHeightContext.Provider, { value: rawHeightState }, children),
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
