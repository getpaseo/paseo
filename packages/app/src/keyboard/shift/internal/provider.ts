import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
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
import { useHardwareKeyboardPresent } from "../../availability";
import {
  resolveIosKeyboardMinHeight,
  resolveKeyboardShift,
  reserveKeyboardLayoutShift,
  shouldReconcileHiddenKeyboardEnd,
} from "./policy";
import { KeyboardShiftContext, KeyboardTargetShiftContext, useKeyboardShift } from "./context";

type KeyboardShiftMode = "translate" | "padding";

export function KeyboardShiftProvider({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const { height: keyboardHeight, progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const hasHardwareKeyboard = useHardwareKeyboardPresent();
  const initialMinHeight = resolveIosKeyboardMinHeight(hasHardwareKeyboard);
  const bottomInset = useSharedValue(insets.bottom);
  const iosMinHeight = useSharedValue(initialMinHeight);
  const isIos = Platform.OS === "ios";
  const isMoving = useSharedValue(false);
  const layoutShift = useSharedValue(0);
  const [targetShift, setTargetShift] = useState(0);
  const bottomInsetRef = useRef(insets.bottom);
  const iosMinHeightRef = useRef(initialMinHeight);
  const lastEventRef = useRef<{ height: number; progress: number; phase: "start" | "end" }>({
    height: 0,
    progress: 0,
    phase: "end",
  });
  const syncTargetFromLastEvent = useCallback(() => {
    const { height, progress, phase } = lastEventRef.current;
    const nextTarget = resolveKeyboardShift({
      rawKeyboardHeight: height,
      keyboardProgress: progress,
      bottomInset: bottomInsetRef.current,
      isIos,
      iosMinHeight: iosMinHeightRef.current,
    });
    const effectivePhase = phase === "start" || isMoving.value ? "start" : "end";
    layoutShift.value = reserveKeyboardLayoutShift({
      current: layoutShift.value,
      target: nextTarget,
      phase: effectivePhase,
    });
    setTargetShift(nextTarget);
  }, [isIos, isMoving, layoutShift]);
  const recordKeyboardEvent = useCallback(
    (height: number, progress: number, phase: "start" | "end") => {
      lastEventRef.current = { height, progress, phase };
      syncTargetFromLastEvent();
    },
    [syncTargetFromLastEvent],
  );
  useEffect(() => {
    bottomInset.value = insets.bottom;
    bottomInsetRef.current = insets.bottom;
    const nextMinHeight = resolveIosKeyboardMinHeight(hasHardwareKeyboard);
    iosMinHeight.value = nextMinHeight;
    iosMinHeightRef.current = nextMinHeight;
    const { height, progress } = lastEventRef.current;
    if (height <= 0 && progress <= 0) return;
    syncTargetFromLastEvent();
  }, [bottomInset, hasHardwareKeyboard, insets.bottom, iosMinHeight, syncTargetFromLastEvent]);

  const shift = useDerivedValue(() => {
    "worklet";
    return resolveKeyboardShift({
      rawKeyboardHeight: Math.abs(keyboardHeight.value),
      keyboardProgress: keyboardProgress.value,
      bottomInset: bottomInset.value,
      isIos,
      iosMinHeight: iosMinHeight.value,
    });
  });

  useGenericKeyboardHandler(
    {
      onStart: (event) => {
        "worklet";
        const eventProgress = event.height > 0 ? 1 : 0;
        const target = resolveKeyboardShift({
          rawKeyboardHeight: event.height,
          keyboardProgress: eventProgress,
          bottomInset: bottomInset.value,
          isIos,
          iosMinHeight: iosMinHeight.value,
        });
        layoutShift.value = reserveKeyboardLayoutShift({
          current: layoutShift.value,
          target,
          phase: "start",
        });
        isMoving.value = true;
        scheduleOnRN(recordKeyboardEvent, event.height, eventProgress, "start");
      },
      onEnd: (event) => {
        "worklet";
        const target = resolveKeyboardShift({
          rawKeyboardHeight: event.height,
          keyboardProgress: event.progress,
          bottomInset: bottomInset.value,
          isIos,
          iosMinHeight: iosMinHeight.value,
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
        scheduleOnRN(recordKeyboardEvent, event.height, event.progress, "end");
      },
    },
    [
      bottomInset,
      iosMinHeight,
      isIos,
      isMoving,
      keyboardHeight,
      keyboardProgress,
      layoutShift,
      recordKeyboardEvent,
    ],
  );

  const value = useMemo(
    () => ({
      shift,
      layoutShift,
      isMoving,
      bottomInset,
    }),
    [bottomInset, isMoving, layoutShift, shift],
  );

  return createElement(
    KeyboardShiftContext.Provider,
    { value },
    createElement(KeyboardTargetShiftContext.Provider, { value: targetShift }, children),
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
