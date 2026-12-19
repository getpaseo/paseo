import { forwardRef, useEffect } from "react";
import type { ReactNode } from "react";
import type { StyleProp, View, ViewProps, ViewStyle } from "react-native";
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { DIALOG_FADE_MS } from "./presence";

export { DIALOG_FADE_MS, useIsDialogPresent } from "./presence";

const FADE_TIMING = { duration: DIALOG_FADE_MS, reduceMotion: ReduceMotion.System };

/**
 * The dialog's dimmed layer. It lands at once, so the screen behind is never seen undimmed while
 * the dialog arrives, and the whole layer fades out when `closing`.
 */
export function DialogFadeOverlay({
  closing,
  style,
  testID,
  children,
}: {
  closing: boolean;
  style: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode;
}) {
  const opacity = useSharedValue(1);
  useEffect(() => {
    opacity.value = withTiming(closing ? 0 : 1, FADE_TIMING);
  }, [closing, opacity]);
  const fadeStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View style={[style, fadeStyle]} testID={testID}>
      {children}
    </Animated.View>
  );
}

/** The dialog card. It fades in on its first frame. */
export const DialogFadeCard = forwardRef<View, ViewProps>(function DialogFadeCard(
  { style, ...props },
  ref,
) {
  const opacity = useSharedValue(0);
  useEffect(() => {
    opacity.value = withTiming(1, FADE_TIMING);
  }, [opacity]);
  const fadeStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.View {...props} ref={ref} style={[style, fadeStyle]} />;
});
