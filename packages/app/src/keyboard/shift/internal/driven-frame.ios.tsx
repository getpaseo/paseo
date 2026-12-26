import { useEffect, useMemo, useRef, type ReactNode, type Ref } from "react";
import { Animated, Platform, StyleSheet, View, type ViewProps } from "react-native";

/**
 * Fabric repaints the committed transform on resize, even while the native driver owns it.
 * Flatten the style so React diffs a single transform entry and leaves the driver's position
 * alone across resizes while real resting-lift changes still land with the layout.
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

export interface IosKeyboardDrivenFrameProps extends ViewProps {
  children: ReactNode;
  translateY: Animated.AnimatedNode;
  enabled: boolean;
  restingLift: number;
  frameRef?: Ref<View>;
}

/**
 * Shared iOS native-driver frame and next-frame catch-up lifecycle used by both
 * `KeyboardTranslateView` (inset-adjusted) and `RawKeyboardTranslateView` (raw window height).
 */
export function IosKeyboardDrivenFrame({
  children,
  translateY,
  enabled,
  restingLift,
  frameRef,
  style,
  ...props
}: IosKeyboardDrivenFrameProps) {
  const enabledValueRef = useRef<Animated.Value | null>(null);
  if (enabledValueRef.current === null) {
    enabledValueRef.current = new Animated.Value(enabled ? 1 : 0);
  }
  const enabledValue = enabledValueRef.current;
  const keyboardStyle = useMemo(
    () => ({ transform: [{ translateY: Animated.multiply(translateY, enabledValue) }] }),
    [enabledValue, translateY],
  );
  const combinedStyle = useMemo(() => [style, keyboardStyle], [keyboardStyle, style]);

  // The driver catches up one frame after mount/rebuild so operations never paint a new mode
  // over the previous layout, and rebuilt clearance graphs repaint immediately.
  useEffect(() => {
    const frame = requestAnimationFrame(() => enabledValue.setValue(enabled ? 1 : 0));
    return () => cancelAnimationFrame(frame);
  }, [enabled, enabledValue, translateY]);

  if (Platform.OS !== "ios") {
    return (
      <Animated.View ref={frameRef} style={combinedStyle} {...props}>
        {children}
      </Animated.View>
    );
  }

  return (
    <DrivenFrame ref={frameRef} style={combinedStyle} restingTranslateY={-restingLift} {...props}>
      {children}
    </DrivenFrame>
  );
}
