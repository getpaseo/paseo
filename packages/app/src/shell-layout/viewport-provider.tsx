import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";
import { resolveWindowChromeObstruction } from "@/utils/desktop-window";
import { WindowInsetsContext } from "@/window-layout/context";
import {
  CompactViewportContext,
  useDimensionsViewport,
  ViewportContext,
  type WindowDimensionsSnapshot,
} from "./viewport-context";
import { buildViewportSnapshotFromWeb } from "./viewport-model";

export function ViewportProvider({
  onCanDockSidebarsChange,
  children,
}: {
  onCanDockSidebarsChange?: (canDockSidebars: boolean) => void;
  children: ReactNode;
}) {
  const { top, right, bottom, left } = useSafeAreaInsets();
  const chrome = useSyncExternalStore(
    desktopWindowChromeHost.subscribe,
    desktopWindowChromeHost.getSnapshot,
    desktopWindowChromeHost.getSnapshot,
  );
  const buildSnapshot = useCallback(
    (window: WindowDimensionsSnapshot, safeArea: EdgeInsets) =>
      buildViewportSnapshotFromWeb({
        width: window.width,
        height: window.height,
        fontScale: window.fontScale,
        safeArea,
        chromeObstruction: resolveWindowChromeObstruction({
          mode: chrome.mode,
          isFullscreen: chrome.isFullscreen,
          topBand: null,
        }),
      }),
    [chrome.mode, chrome.isFullscreen],
  );
  const safeArea: EdgeInsets = { top, right, bottom, left };
  const { snapshot, isCompact } = useDimensionsViewport({
    safeArea,
    onCanDockSidebarsChange,
    buildSnapshot,
  });

  return (
    <ViewportContext.Provider value={snapshot}>
      <CompactViewportContext.Provider value={isCompact}>
        <WindowInsetsContext.Provider value={snapshot.safeArea}>
          {children}
        </WindowInsetsContext.Provider>
      </CompactViewportContext.Provider>
    </ViewportContext.Provider>
  );
}
