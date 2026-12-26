import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";
import { resolveWindowChromeObstruction } from "@/utils/desktop-window";
import { WindowInsetsContext } from "@/window-layout/context";
import {
  CompactViewportContext,
  publishCurrentViewportSnapshot,
  useSyncedWindowDimensions,
  ViewportContext,
  type WindowDimensionsSnapshot,
} from "./viewport-context";
import { buildViewportSnapshotFromWeb, isPhoneShell } from "./viewport-model";

export function ViewportProvider({
  onCanDockSidebarsChange,
  children,
}: {
  onCanDockSidebarsChange?: (canDockSidebars: boolean) => void;
  children: ReactNode;
}) {
  const { top, right, bottom, left } = useSafeAreaInsets();
  const horizontalInsetsRef = useRef({ left, right });
  const onCanDockChangeRef = useRef(onCanDockSidebarsChange);
  useLayoutEffect(() => {
    horizontalInsetsRef.current = { left, right };
    onCanDockChangeRef.current = onCanDockSidebarsChange;
  }, [left, right, onCanDockSidebarsChange]);

  const handleDimensionsChange = useCallback((next: WindowDimensionsSnapshot) => {
    const notify = onCanDockChangeRef.current;
    if (!notify) return;
    notify(
      !isPhoneShell({
        width: next.width,
        safeArea: { ...horizontalInsetsRef.current, top: 0, bottom: 0 },
      }),
    );
  }, []);

  const { width, height, fontScale } = useSyncedWindowDimensions(handleDimensionsChange);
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

  const isCompact = isPhoneShell(snapshot);
  const canDockSidebars = !isCompact;

  useLayoutEffect(() => {
    publishCurrentViewportSnapshot(snapshot);
    return () => {
      publishCurrentViewportSnapshot(null);
    };
  }, [snapshot]);

  useLayoutEffect(() => {
    onCanDockChangeRef.current?.(canDockSidebars);
  }, [canDockSidebars]);

  return (
    <ViewportContext.Provider value={snapshot}>
      <CompactViewportContext.Provider value={isCompact}>
        <WindowInsetsContext.Provider value={snapshot.safeArea}>
          <SafeAreaInsetsContext.Provider value={snapshot.safeArea}>
            {children}
          </SafeAreaInsetsContext.Provider>
        </WindowInsetsContext.Provider>
      </CompactViewportContext.Provider>
    </ViewportContext.Provider>
  );
}
