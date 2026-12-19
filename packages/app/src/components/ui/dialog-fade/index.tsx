import { useEffect } from "react";
import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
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
 * The dialog's dimmed layer, card included. The whole layer fades in on its first frame and out
 * when `closing`, so the backdrop and the card move together and the card never fades twice.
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
  const opacity = useSharedValue(0);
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
