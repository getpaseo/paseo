import { useEffect, useState, useSyncExternalStore } from "react";
import { useColorScheme, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { StyleSheet } from "react-native-unistyles";
import * as SplashScreen from "expo-splash-screen";
import { PaseoLogo } from "@/components/icons/paseo-logo";

// Android hands its splash to the app in a way the app cannot time: the system can show one app
// frame before its copy of the splash draws, and a frame the app draws first can be empty. So the
// native splash leaves as soon as React commits this screen, which looks the same as the splash,
// and this screen covers the app until launch is done.

// The splash colours from the expo-splash-screen entry in app.config.js. Android picks them from
// the system dark mode, not from the app theme.
const SPLASH_BACKGROUND = { dark: "#000000", light: "#ffffff" } as const;
// Android draws a splash icon without a background inside a 192dp circle.
const ICON_CIRCLE_SIZE = 192;
// The splash icon's glyph is 135dp wide, which the logo's glyph reaches at this SVG size.
const LOGO_SIZE = 182;
const EXIT_MS = 200;

let launchDone = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isLaunchDone(): boolean {
  return launchDone;
}

/** Android: this screen covers the app until launch is done, then fades out. */
export const launchSurface = {
  keep(): void {
    void SplashScreen.preventAutoHideAsync().catch(() => undefined);
    // The system's copy of the splash fades over this screen, which looks the same.
    SplashScreen.setOptions({ duration: 150, fade: true });
  },
  leave(): void {
    if (launchDone) return;
    launchDone = true;
    for (const listener of listeners) listener();
  },
};

export function LaunchScreen() {
  const leaving = useSyncExternalStore(subscribe, isLaunchDone);
  const [gone, setGone] = useState(false);
  const scheme = useColorScheme() === "light" ? "light" : "dark";
  const opacity = useSharedValue(1);
  const fadeStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  useEffect(() => {
    SplashScreen.hide();
  }, []);

  useEffect(() => {
    if (!leaving) return;
    opacity.value = withTiming(0, { duration: EXIT_MS }, (finished) => {
      if (finished) scheduleOnRN(setGone, true);
    });
  }, [leaving, opacity]);

  if (gone) return null;
  return (
    <Animated.View
      pointerEvents={leaving ? "none" : "auto"}
      style={[styles.screen, { backgroundColor: SPLASH_BACKGROUND[scheme] }, fadeStyle]}
    >
      <View style={styles.iconCircle}>
        <View style={styles.logo}>
          <PaseoLogo size={LOGO_SIZE} color="#ffffff" />
        </View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  screen: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  iconCircle: {
    width: ICON_CIRCLE_SIZE,
    height: ICON_CIRCLE_SIZE,
    borderRadius: ICON_CIRCLE_SIZE / 2,
    backgroundColor: "#000000",
    alignItems: "center",
    justifyContent: "center",
  },
  logo: {
    // Optical: the glyph sits right of the SVG's centre. The splash centres the glyph.
    transform: [{ translateX: -4 }],
  },
});
