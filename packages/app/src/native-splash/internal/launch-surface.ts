import * as SplashScreen from "expo-splash-screen";

// iOS fades the native splash straight into the first screen.
const FADE_MS = 150;

/** iOS and web: the native splash itself covers the app until launch is done. */
export const launchSurface = {
  keep(): void {
    // Taking control stops expo-router from hiding the splash when navigation is ready.
    void SplashScreen.preventAutoHideAsync().catch(() => undefined);
    SplashScreen.setOptions({ duration: FADE_MS, fade: true });
  },
  leave(): void {
    SplashScreen.hide();
  },
};

export function LaunchScreen(): null {
  return null;
}
