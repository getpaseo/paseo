import { useContext, useEffect, useMemo, useRef, type ReactNode, type Ref } from "react";
import { Animated, StyleSheet, useAnimatedValue, View, type ViewProps } from "react-native";
import { useKeyboardAnimation } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardTargetShiftContext, KeyboardTranslationContext } from "./context";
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

/**
 * Fabric repaints the committed transform on resize, even while the native driver
 * owns it. React Native diffs style arrays entry by entry, so a change to Animated's
 * lagging JS value can resend an unchanged resting lift as Send shrinks the view.
 * Give React a single transform to diff so that resize leaves the driver's position
 * alone. Real changes to the resting lift still land with the layout.
 */
function RestingFrame({
  restingTranslateY,
  style,
  ...props
}: ViewProps & { restingTranslateY: number; ref?: Ref<View> }) {
  const resting = useMemo(
    () => ({ ...StyleSheet.flatten(style), transform: [{ translateY: restingTranslateY }] }),
    [restingTranslateY, style],
  );
  return <View {...props} style={resting} />;
}

const DrivenFrame = Animated.createAnimatedComponent(RestingFrame);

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
  const enabledValue = useAnimatedValue(enabled ? 1 : 0);
  const keyboardStyle = useMemo(
    () => ({ transform: [{ translateY: Animated.multiply(translateY, enabledValue) }] }),
    [enabledValue, translateY],
  );

  // A change of mode or clearance lands with the layout that carries it: the commit holds
  // the new resting lift, and Fabric paints a driven view's committed transform when the
  // commit resizes the view. A caller that changes `enabled` must do it on the view the
  // change resizes; without a resize the old lift stays until the driver catches up below.
  const targetShift = useContext(KeyboardTargetShiftContext);
  const restingLift = resolveKeyboardLift({
    shift: targetShift,
    enabled,
    bottomClearance,
    keyboardGap,
  });

  // The driver catches up one frame later, when the commit has mounted. Its operations
  // are not ordered with a mount: sent from the commit, they could paint the new mode
  // over the old layout. After the mount they repaint what Fabric already painted. A
  // rebuilt graph (a new bottomClearance after rotation) needs the same push, or it
  // keeps the old lift until the keyboard next moves.
  useEffect(() => {
    const frame = requestAnimationFrame(() => enabledValue.setValue(enabled ? 1 : 0));
    return () => cancelAnimationFrame(frame);
  }, [enabled, enabledValue, translateY]);

  const frameRef = useRef<View>(null);
  const translation = useMemo(
    () => ({ enabled, bottomClearance, keyboardGap }),
    [bottomClearance, enabled, keyboardGap],
  );
  const scope = useKeyboardTranslationScope(frameRef, translation);

  return (
    <DrivenFrame
      ref={frameRef}
      style={[style, keyboardStyle]}
      restingTranslateY={-restingLift}
      {...props}
    >
      <KeyboardTranslationContext.Provider value={scope}>
        {children}
      </KeyboardTranslationContext.Provider>
    </DrivenFrame>
  );
}
