import { useMemo, useRef } from "react";
import type { View } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useBottomClearance, KeyboardTranslationContext, useKeyboardShift } from "./context";
import { useKeyboardTranslationScope } from "./measure";
import { resolveKeyboardLift } from "./policy";
import type { KeyboardTranslateViewProps } from "./translate-props";

export function KeyboardTranslateView({
  children,
  enabled = true,
  localClearance,
  bottomClearance: resolvedClearance,
  keyboardGap = 0,
  style,
  ...props
}: KeyboardTranslateViewProps) {
  const bottomClearance = useBottomClearance({
    localClearance,
    bottomClearance: resolvedClearance,
  });
  const { shift } = useKeyboardShift();
  const frameRef = useRef<View>(null);
  const translation = useMemo(
    () => ({ enabled, bottomClearance, keyboardGap }),
    [bottomClearance, enabled, keyboardGap],
  );
  const scope = useKeyboardTranslationScope(frameRef, translation);
  const keyboardStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -resolveKeyboardLift({ shift: shift.value, ...translation }) }],
  }));

  return (
    <Animated.View ref={frameRef} style={[style, keyboardStyle]} {...props}>
      <KeyboardTranslationContext.Provider value={scope}>
        {children}
      </KeyboardTranslationContext.Provider>
    </Animated.View>
  );
}
