import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  Dimensions,
  StyleSheet,
  useWindowDimensions,
  View,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { TopBandContext, WindowInsetsContext, WindowLayoutContext } from "@/window-layout/context";
import { syncShellStoresForViewportWidth } from "./store-sync";
import type { NativeWindowGeometryEvent } from "./types";
import { CompactViewportContext, ViewportContext } from "./viewport-context";
import {
  areNativeGeometryEventsEqual,
  buildViewportSnapshotFromNative,
  isCompactViewportWidth,
  ZERO_SAFE_AREA_INSETS,
} from "./viewport-model";

export type GeometryProbeProps = ViewProps & {
  onGeometryChange: (event: NativeSyntheticEvent<NativeWindowGeometryEvent>) => void;
};

function FallbackNativeViewportProvider({ children }: { children: ReactNode }) {
  const { width, height, fontScale } = useWindowDimensions();
  const { top, right, bottom, left } = useSafeAreaInsets();

  useEffect(() => {
    syncShellStoresForViewportWidth(Dimensions.get("window").width);
    const subscription = Dimensions.addEventListener("change", ({ window }) => {
      syncShellStoresForViewportWidth(window.width);
    });
    return () => subscription.remove();
  }, []);
  const { snapshot } = useMemo(
    () =>
      buildViewportSnapshotFromNative({
        nativeEvent: null,
        fallbackWindow: { width, height, fontScale: fontScale || 1 },
        fallbackInsets: { top, right, bottom, left },
      }),
    [width, height, fontScale, top, right, bottom, left],
  );

  const isCompact = isCompactViewportWidth(snapshot.width);

  return (
    <ViewportContext.Provider value={snapshot}>
      <CompactViewportContext.Provider value={isCompact}>
        <TopBandContext.Provider value={null}>
          <WindowLayoutContext.Provider value={null}>
            <WindowInsetsContext.Provider value={snapshot.windowSafeArea}>
              {children}
            </WindowInsetsContext.Provider>
          </WindowLayoutContext.Provider>
        </TopBandContext.Provider>
      </CompactViewportContext.Provider>
    </ViewportContext.Provider>
  );
}

function AtomicNativeViewportProvider({
  probeComponent: Probe,
  children,
}: {
  probeComponent: ComponentType<GeometryProbeProps>;
  children: ReactNode;
}) {
  const [nativeEvent, setNativeEvent] = useState<NativeWindowGeometryEvent | null>(null);
  const onGeometryChange = useCallback((event: NativeSyntheticEvent<NativeWindowGeometryEvent>) => {
    const next = event.nativeEvent;
    if (next.bounds.width > 0 && next.bounds.height > 0) {
      syncShellStoresForViewportWidth(next.bounds.width);
    }
    setNativeEvent((current) => (areNativeGeometryEventsEqual(current, next) ? current : next));
  }, []);

  const { width, height, fontScale } = useWindowDimensions();
  const systemInsets = useSafeAreaInsets();

  const hasAtomicBounds =
    nativeEvent !== null && nativeEvent.bounds.width > 0 && nativeEvent.bounds.height > 0;
  const hasAtomicInsets = hasAtomicBounds && nativeEvent.safeAreaInsets != null;
  const hasAtomicFontScale =
    hasAtomicBounds && typeof nativeEvent.fontScale === "number" && nativeEvent.fontScale > 0;

  // Mask out fallback dependencies once the native event provides them atomically so separate
  // RN Dimensions / SafeAreaProvider updates do not re-emit a new snapshot reference.
  const fallbackWidth = hasAtomicBounds ? 0 : width;
  const fallbackHeight = hasAtomicBounds ? 0 : height;
  const fallbackFontScale = hasAtomicFontScale ? 1 : fontScale || 1;
  const fallbackTop = hasAtomicInsets ? 0 : systemInsets.top;
  const fallbackRight = hasAtomicInsets ? 0 : systemInsets.right;
  const fallbackBottom = hasAtomicInsets ? 0 : systemInsets.bottom;
  const fallbackLeft = hasAtomicInsets ? 0 : systemInsets.left;

  const resolved = useMemo(
    () =>
      buildViewportSnapshotFromNative({
        nativeEvent,
        fallbackWindow: {
          width: fallbackWidth,
          height: fallbackHeight,
          fontScale: fallbackFontScale,
        },
        fallbackInsets: hasAtomicInsets
          ? ZERO_SAFE_AREA_INSETS
          : {
              top: fallbackTop,
              right: fallbackRight,
              bottom: fallbackBottom,
              left: fallbackLeft,
            },
      }),
    [
      nativeEvent,
      hasAtomicInsets,
      fallbackWidth,
      fallbackHeight,
      fallbackFontScale,
      fallbackTop,
      fallbackRight,
      fallbackBottom,
      fallbackLeft,
    ],
  );

  const isCompact = isCompactViewportWidth(resolved.snapshot.width);

  return (
    <View style={styles.root}>
      <Probe
        pointerEvents="none"
        style={StyleSheet.absoluteFill}
        onGeometryChange={onGeometryChange}
      />
      <ViewportContext.Provider value={resolved.snapshot}>
        <CompactViewportContext.Provider value={isCompact}>
          <WindowLayoutContext.Provider value={resolved.windowLayout}>
            <TopBandContext.Provider value={resolved.snapshot.topBand}>
              <WindowInsetsContext.Provider value={resolved.snapshot.windowSafeArea}>
                <SafeAreaInsetsContext.Provider value={resolved.snapshot.safeArea}>
                  {children}
                </SafeAreaInsetsContext.Provider>
              </WindowInsetsContext.Provider>
            </TopBandContext.Provider>
          </WindowLayoutContext.Provider>
        </CompactViewportContext.Provider>
      </ViewportContext.Provider>
    </View>
  );
}

export function NativeViewportProviderView({
  probeComponent,
  children,
}: {
  probeComponent: ComponentType<GeometryProbeProps> | null;
  children: ReactNode;
}) {
  if (!probeComponent) {
    return <FallbackNativeViewportProvider>{children}</FallbackNativeViewportProvider>;
  }
  return (
    <AtomicNativeViewportProvider probeComponent={probeComponent}>
      {children}
    </AtomicNativeViewportProvider>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
