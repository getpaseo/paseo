import { View } from "react-native";
import { Redirect, type Href } from "expo-router";
import { StyleSheet } from "react-native-unistyles";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import { useNativeSplashHold } from "@/native-splash";
import { StartupSplashScreen, type StartupSplashBootstrapState } from "./startup-splash-screen";

interface StartupRouteSurfaceProps {
  redirectHref: Href | null;
  bootstrapState?: StartupSplashBootstrapState;
}

const styles = StyleSheet.create((theme) => ({
  redirectPlaceholder: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
}));

function StartupRedirectPlaceholder() {
  useNativeSplashHold(true);
  return <View style={styles.redirectPlaceholder} />;
}

/**
 * Renders the startup splash while waiting, or a lightweight surface0 placeholder when startup
 * redirects immediately on render 1 (avoiding mounting and immediately tearing down the animated
 * splash logo). If startup did enter splash first, keeps the splash mounted across the redirect
 * so there is no visual flash before the destination paints.
 */
export function StartupRouteSurface({ redirectHref, bootstrapState }: StartupRouteSurfaceProps) {
  const hasShownSplash = useLatchedBoolean(redirectHref === null);
  const surface = hasShownSplash ? (
    <StartupSplashScreen bootstrapState={bootstrapState} />
  ) : (
    <StartupRedirectPlaceholder />
  );

  if (redirectHref !== null) {
    return (
      <>
        {surface}
        <Redirect href={redirectHref} />
      </>
    );
  }

  return surface;
}
