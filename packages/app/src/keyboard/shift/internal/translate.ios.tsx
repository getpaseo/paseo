import { useContext, useMemo, useRef, type ReactNode } from "react";
import { Animated, type View, type ViewProps } from "react-native";
import { useKeyboardAnimation } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardTargetShiftContext, KeyboardTranslationContext } from "./context";
import { IosKeyboardDrivenFrame } from "./driven-frame.ios";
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
  bottomClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: KeyboardTranslateViewProps) {
  const insets = useSafeAreaInsets();
  const { height, progress } = useKeyboardAnimation();
  // Mirrors resolveKeyboardLift on the native driver: `overlap` is the negated shift.
  const translateY = useMemo(() => {
    const overlap = Animated.add(height, Animated.multiply(progress, insets.bottom));
    const lift = Animated.add(overlap, bottomClearance).interpolate({
      inputRange: [-1, 0],
      outputRange: [-1, 0],
      extrapolateLeft: "extend",
      extrapolateRight: "clamp",
    });
    if (!(keyboardGap > 0)) return lift;
    const gap = overlap.interpolate({
      inputRange: [-keyboardGap, 0],
      outputRange: [-keyboardGap, 0],
      extrapolate: "clamp",
    });
    return Animated.add(lift, gap);
  }, [bottomClearance, height, insets.bottom, keyboardGap, progress]);

  const targetShift = useContext(KeyboardTargetShiftContext);
  const restingLift = resolveKeyboardLift({
    shift: targetShift,
    enabled,
    bottomClearance,
    keyboardGap,
  });

  const frameRef = useRef<View>(null);
  const translation = useMemo(
    () => ({ enabled, bottomClearance, keyboardGap }),
    [bottomClearance, enabled, keyboardGap],
  );
  const scope = useKeyboardTranslationScope(frameRef, translation);

  return (
    <IosKeyboardDrivenFrame
      frameRef={frameRef}
      translateY={translateY}
      enabled={enabled}
      restingLift={restingLift}
      style={style}
      {...props}
    >
      <KeyboardTranslationContext.Provider value={scope}>
        {children}
      </KeyboardTranslationContext.Provider>
    </IosKeyboardDrivenFrame>
  );
}
