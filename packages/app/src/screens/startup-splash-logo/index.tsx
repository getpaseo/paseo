import { useEffect, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import MaskedView from "@react-native-masked-view/masked-view";
import Svg, { Defs, LinearGradient as SvgLinearGradient, Rect, Stop } from "react-native-svg";
import { withUnistyles } from "react-native-unistyles";
import { PaseoLogo } from "@/components/icons/paseo-logo";
import type { Theme } from "@/styles/theme";
import {
  MOBILE_SPLASH_LOGO_SIZE,
  SPLASH_SHIMMER_DURATION_MS,
  SPLASH_SHIMMER_PEAK_WIDTH,
} from "./shimmer";

const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});

const styles = StyleSheet.create({
  logo: {
    // Optical: the glyph sits right of the SVG's centre. The launch splash centres the glyph.
    transform: [{ translateX: -4 }],
  },
  shimmerMask: {
    width: MOBILE_SPLASH_LOGO_SIZE,
    height: MOBILE_SPLASH_LOGO_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  nativeShimmerTrack: {
    width: MOBILE_SPLASH_LOGO_SIZE,
    height: MOBILE_SPLASH_LOGO_SIZE,
    overflow: "hidden",
  },
  nativeShimmerBase: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  nativeShimmerPeak: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: SPLASH_SHIMMER_PEAK_WIDTH,
    height: MOBILE_SPLASH_LOGO_SIZE,
  },
});

function ShimmerPeakGradient() {
  return (
    <Svg width="100%" height="100%" preserveAspectRatio="none">
      <Defs>
        <SvgLinearGradient id="splashShimmer" x1="0" y1="0" x2="1" y2="0">
          <Stop offset="0" stopColor="#FFFFFF" stopOpacity="0" />
          <Stop offset="0.5" stopColor="#FFFFFF" stopOpacity="0.4" />
          <Stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
        </SvgLinearGradient>
      </Defs>
      <Rect x="0" y="0" width="100%" height="100%" fill="url(#splashShimmer)" />
    </Svg>
  );
}

function NativeStartupSplashLogo({ color = "#fafafa" }: { color?: string }) {
  const shimmerTranslateX = useSharedValue(-SPLASH_SHIMMER_PEAK_WIDTH);

  useEffect(() => {
    shimmerTranslateX.value = -SPLASH_SHIMMER_PEAK_WIDTH;
    shimmerTranslateX.value = withRepeat(
      withTiming(MOBILE_SPLASH_LOGO_SIZE + SPLASH_SHIMMER_PEAK_WIDTH, {
        duration: SPLASH_SHIMMER_DURATION_MS,
        easing: Easing.linear,
      }),
      -1,
      false,
    );
    return () => {
      cancelAnimation(shimmerTranslateX);
    };
  }, [shimmerTranslateX]);

  const peakStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: shimmerTranslateX.value }],
  }));

  const peakCombinedStyle = useMemo(() => [styles.nativeShimmerPeak, peakStyle], [peakStyle]);

  const maskElement = useMemo(
    () => (
      <View style={styles.shimmerMask}>
        <PaseoLogo size={MOBILE_SPLASH_LOGO_SIZE} color="#000000" />
      </View>
    ),
    [],
  );

  return (
    <View testID="startup-splash-logo" style={styles.logo}>
      <MaskedView style={styles.nativeShimmerTrack} maskElement={maskElement}>
        <View style={styles.nativeShimmerTrack}>
          <View style={styles.nativeShimmerBase}>
            <PaseoLogo size={MOBILE_SPLASH_LOGO_SIZE} color={color} />
          </View>
          <Animated.View style={peakCombinedStyle}>
            <ShimmerPeakGradient />
          </Animated.View>
        </View>
      </MaskedView>
    </View>
  );
}

export const StartupSplashLogo = withUnistyles(NativeStartupSplashLogo, foregroundColorMapping);
