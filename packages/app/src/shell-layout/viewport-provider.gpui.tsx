import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { useWindowDimensions } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";
import { resolveWindowChromeObstruction } from "@/utils/desktop-window";
import { WindowInsetsContext } from "@/window-layout/context";
import { ViewportContext } from "./viewport-context";
import { buildViewportSnapshotFromWeb } from "./viewport-model";

export function ViewportProvider({ children }: { children: ReactNode }) {
  const { width, height, fontScale } = useWindowDimensions();
  const { top, right, bottom, left } = useSafeAreaInsets();
  const chrome = useSyncExternalStore(
    desktopWindowChromeHost.subscribe,
    desktopWindowChromeHost.getSnapshot,
    desktopWindowChromeHost.getSnapshot,
  );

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

  return (
    <ViewportContext.Provider value={snapshot}>
      <WindowInsetsContext.Provider value={snapshot.windowSafeArea}>
        <SafeAreaInsetsContext.Provider value={snapshot.safeArea}>
          {children}
        </SafeAreaInsetsContext.Provider>
      </WindowInsetsContext.Provider>
    </ViewportContext.Provider>
  );
}
