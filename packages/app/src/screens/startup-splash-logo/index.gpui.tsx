import { useEffect, useMemo, useRef } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import MaskedView from "@react-native-masked-view/masked-view";
import { withUnistyles } from "react-native-unistyles";
import { PaseoLogo } from "@/components/icons/paseo-logo";
import { useIndicatorMotion } from "@/components/indicator-motion";
import type { Theme } from "@/styles/theme";
import {
  DESKTOP_SPLASH_LOGO_SIZE,
  SPLASH_SHIMMER_DURATION_MS,
  SPLASH_SHIMMER_PEAK_WIDTH,
  buildSplashShimmerGradient,
  getSplashShimmerStrip,
} from "./shimmer";

const STRIP = getSplashShimmerStrip(DESKTOP_SPLASH_LOGO_SIZE, SPLASH_SHIMMER_PEAK_WIDTH);

const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});

// Plain React Native styles: the sweeping gradient sits on a native-driver `Animated.View`
// inside `RNCMaskedView` (`maskChildren: true`). See docs/unistyles.md.
const styles = StyleSheet.create({
  track: {
    width: DESKTOP_SPLASH_LOGO_SIZE,
    height: DESKTOP_SPLASH_LOGO_SIZE,
    overflow: "hidden",
  },
  mask: {
    width: DESKTOP_SPLASH_LOGO_SIZE,
    height: DESKTOP_SPLASH_LOGO_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  strip: {
    position: "absolute",
    top: 0,
    left: 0,
    width: STRIP.stripWidth,
    height: DESKTOP_SPLASH_LOGO_SIZE,
  },
});

function GpuiStartupSplashLogo({ color = "#fafafa" }: { color?: string }) {
  const motion = useIndicatorMotion();
  const translateX = useRef(new Animated.Value(STRIP.fromX, { useNativeDriver: true })).current;

  useEffect(() => {
    if (motion !== "moving") {
      return;
    }
    translateX.setValue(STRIP.fromX);
    const loop = Animated.loop(
      Animated.timing(translateX, {
        toValue: STRIP.toX,
        duration: SPLASH_SHIMMER_DURATION_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [motion, translateX]);

  const maskElement = useMemo(
    () => (
      <View style={styles.mask}>
        <PaseoLogo size={DESKTOP_SPLASH_LOGO_SIZE} color="#000000" />
      </View>
    ),
    [],
  );

  const stripStyle = useMemo(
    () => [
      styles.strip,
      {
        experimental_backgroundImage: buildSplashShimmerGradient(color, STRIP),
        transform: [{ translateX }],
      },
    ],
    [color, translateX],
  );

  if (motion === "resting") {
    return (
      <View testID="startup-splash-logo" style={styles.track}>
        <PaseoLogo size={DESKTOP_SPLASH_LOGO_SIZE} color={color} />
      </View>
    );
  }

  return (
    <View testID="startup-splash-logo" style={styles.track}>
      <MaskedView style={styles.track} maskElement={maskElement}>
        <Animated.View style={stripStyle} />
      </MaskedView>
    </View>
  );
}

export const StartupSplashLogo = withUnistyles(GpuiStartupSplashLogo, foregroundColorMapping);
