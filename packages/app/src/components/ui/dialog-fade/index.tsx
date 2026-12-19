import { useEffect } from "react";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { StyleProp, ViewStyle } from "react-native";
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useDialogDim } from "./backdrop";
import { DIALOG_FADE_MS } from "./presence";

export { DIALOG_FADE_MS, useIsDialogPresent } from "./presence";

const FADE_TIMING = { duration: DIALOG_FADE_MS, reduceMotion: ReduceMotion.System };
const AT_ONCE = { duration: 0 };

/**
 * A dialog that fades. The card layer fades in on its first frame and out when `closing`. The dim
 * behind it fades with it when the dialog is alone and never doubles up when dialogs stack; see
 * `useDialogDim`.
 */
export function DialogFadeOverlay({
  closing,
  backdropColor,
  style,
  layerStyle,
  testID,
  children,
}: {
  closing: boolean;
  backdropColor: string;
  /** The root, which holds the dim and the layer. */
  style: StyleProp<ViewStyle>;
  /** The layer that holds the dialog and fades with it. */
  layerStyle: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode;
}) {
  const dim = useDialogDim({ closing });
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
    <View style={style} testID={testID}>
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: backdropColor }, dimStyle]}
        testID={testID ? `${testID}-backdrop` : undefined}
      />
      <Animated.View style={[layerStyle, layerFade]}>{children}</Animated.View>
    </View>
  );
}
