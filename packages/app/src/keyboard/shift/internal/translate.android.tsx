import { useContext, useMemo, useRef, type ReactNode } from "react";
import type { View, ViewProps } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { KeyboardViewportClearance, KeyboardTranslationContext, useKeyboardShift } from "./context";
import { useKeyboardTranslationScope } from "./measure";
import { resolveKeyboardLift } from "./policy";

interface KeyboardTranslateViewProps extends ViewProps {
  children: ReactNode;
  enabled?: boolean;
  /** Space below the view's resting position that the keyboard may fill before the view moves. */
  bottomClearance?: number;
  /**
   * Distance the view rises beyond the keyboard's overlap of the safe area, so content
   * resting on the safe-area boundary keeps this gap above the open keyboard.
   */
  keyboardGap?: number;
}

export function KeyboardTranslateView({
  children,
  enabled = true,
  bottomClearance: localClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: KeyboardTranslateViewProps) {
  const bottomClearance = useContext(KeyboardViewportClearance) + localClearance;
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
