import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { View } from "react-native";
import { Redirect, type Href } from "expo-router";
import { StyleSheet } from "react-native-unistyles";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import { useNativeSplashHold } from "@/native-splash";
import { StartupSplashScreen, type StartupSplashBootstrapState } from "./startup-splash-screen";

interface StartupSplashContinuityStore {
  hasShown(): boolean;
  markShown(): void;
  subscribe(listener: () => void): () => void;
}

function createStartupSplashContinuityStore(): StartupSplashContinuityStore {
  let shown = false;
  const listeners = new Set<() => void>();

  return {
    hasShown: () => shown,
    markShown() {
      if (shown) {
        return;
      }
      shown = true;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const StartupSplashContinuityContext = createContext<StartupSplashContinuityStore | null>(null);

const NOOP_SUBSCRIBE = () => () => {};
const ALWAYS_FALSE = () => false;

/**
 * Shares whether startup entered the animated splash across route transitions (for example,
 * `/` -> `/h/[serverId]` -> `/h/[serverId]/workspace/[workspaceId]`), so a slow launch never
 * drops the splash to an empty frame at the host-index hop.
 */
export function StartupSplashContinuityProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createStartupSplashContinuityStore);
  return (
    <StartupSplashContinuityContext.Provider value={store}>
      {children}
    </StartupSplashContinuityContext.Provider>
  );
}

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
 * splash logo). If startup entered splash on this or an earlier startup route, keeps the splash
 * mounted across the redirect so there is no visual flash before the destination paints.
 */
export function StartupRouteSurface({ redirectHref, bootstrapState }: StartupRouteSurfaceProps) {
  const continuity = useContext(StartupSplashContinuityContext);
  const sharedSplashShown = useSyncExternalStore(
    continuity ? continuity.subscribe : NOOP_SUBSCRIBE,
    continuity ? continuity.hasShown : ALWAYS_FALSE,
    continuity ? continuity.hasShown : ALWAYS_FALSE,
  );
  const localSplashShown = useLatchedBoolean(redirectHref === null);
  const showSplash = redirectHref === null || localSplashShown || sharedSplashShown;

  useLayoutEffect(() => {
    if (redirectHref === null) {
      continuity?.markShown();
    }
  }, [continuity, redirectHref]);

  const surface = showSplash ? (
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
