import { useEffect } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { DIALOG_FADE_MS } from "./presence";
import type { DialogFadeOverlayProps } from "./types";

export { DIALOG_FADE_MS, useDialogLifetime } from "./presence";
export type { DialogLifetime } from "./presence";
export type { DialogFadeOverlayProps } from "./types";

const FADE_TIMING = { duration: DIALOG_FADE_MS, reduceMotion: ReduceMotion.System };
const AT_ONCE = { duration: 0 };

const NO_INPUT = { pointerEvents: "none" } as const;
const NOT_RENDERED = { display: "none" } as const;

/**
 * A dialog that fades. The card layer fades in on its first frame and out when `closing`, and the
 * dim fades as its `dim` says.
 */
export function DialogFadeOverlay({
  closing,
  inert,
  dim,
  backdropColor,
  style,
  layerStyle,
  testID,
  children,
}: DialogFadeOverlayProps) {
  const dimOpacity = useSharedValue(0);
  useEffect(() => {
    dimOpacity.value = withTiming(dim.shown ? 1 : 0, dim.animated ? FADE_TIMING : AT_ONCE);
  }, [dim, dimOpacity]);
  const dimStyle = useAnimatedStyle(() => ({ opacity: dimOpacity.value }));

  const layerOpacity = useSharedValue(0);
  useEffect(() => {
    layerOpacity.value = withTiming(closing ? 0 : 1, FADE_TIMING);
  }, [closing, layerOpacity]);
  const layerFade = useAnimatedStyle(() => ({ opacity: layerOpacity.value }));

  return (
    <View style={[style, inert && NO_INPUT]} testID={testID}>
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: backdropColor }, dimStyle]}
        testID={testID ? `${testID}-backdrop` : undefined}
      />
      <Animated.View
        style={[layerStyle, layerFade, inert && NOT_RENDERED]}
        testID={testID ? `${testID}-layer` : undefined}
      >
        {children}
      </Animated.View>
    </View>
  );
}
