import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { Dimensions, useWindowDimensions } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";
import { resolveWindowChromeObstruction } from "@/utils/desktop-window";
import { WindowInsetsContext } from "@/window-layout/context";
import { syncShellStoresForViewportWidth } from "./store-sync";
import { CompactViewportContext, ViewportContext } from "./viewport-context";
import { buildViewportSnapshotFromWeb, isCompactViewportWidth } from "./viewport-model";

export function ViewportProvider({ children }: { children: ReactNode }) {
  const { width, height, fontScale } = useWindowDimensions();
  const { top, right, bottom, left } = useSafeAreaInsets();
  const chrome = useSyncExternalStore(
    desktopWindowChromeHost.subscribe,
    desktopWindowChromeHost.getSnapshot,
    desktopWindowChromeHost.getSnapshot,
  );

  useEffect(() => {
    syncShellStoresForViewportWidth(Dimensions.get("window").width);
    const subscription = Dimensions.addEventListener("change", ({ window }) => {
      syncShellStoresForViewportWidth(window.width);
    });
    return () => subscription.remove();
  }, []);

  const snapshot = useMemo(
    () =>
      buildViewportSnapshotFromWeb({
        width,
        height,
        fontScale: fontScale || 1,
        safeArea: { top, right, bottom, left },
        chromeObstruction: resolveWindowChromeObstruction({
          mode: chrome.mode,
          isFullscreen: chrome.isFullscreen,
          topBand: null,
        }),
        zeroTopInset: true,
      }),
    [width, height, fontScale, top, right, bottom, left, chrome.mode, chrome.isFullscreen],
  );

  const isCompact = isCompactViewportWidth(snapshot.width);

  return (
    <ViewportContext.Provider value={snapshot}>
      <CompactViewportContext.Provider value={isCompact}>
        <WindowInsetsContext.Provider value={snapshot.windowSafeArea}>
          <SafeAreaInsetsContext.Provider value={snapshot.safeArea}>
            {children}
          </SafeAreaInsetsContext.Provider>
        </WindowInsetsContext.Provider>
      </CompactViewportContext.Provider>
    </ViewportContext.Provider>
  );
}
