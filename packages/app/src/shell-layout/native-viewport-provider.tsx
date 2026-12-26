import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  StyleSheet,
  useWindowDimensions,
  View,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { TopBandContext, WindowInsetsContext, WindowLayoutContext } from "@/window-layout/context";
import type { NativeWindowGeometryEvent } from "./types";
import {
  CompactViewportContext,
  publishCurrentViewportSnapshot,
  useSyncedWindowDimensions,
  ViewportContext,
  type WindowDimensionsSnapshot,
} from "./viewport-context";
import {
  areNativeGeometryEventsEqual,
  buildViewportSnapshotFromNative,
  isPhoneShell,
  ZERO_SAFE_AREA_INSETS,
} from "./viewport-model";

export type GeometryProbeProps = ViewProps & {
  onGeometryChange: (event: NativeSyntheticEvent<NativeWindowGeometryEvent>) => void;
};

function FallbackNativeViewportProvider({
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

  const { snapshot } = useMemo(
    () =>
      buildViewportSnapshotFromNative({
        nativeEvent: null,
        fallbackWindow: { width, height, fontScale: fontScale || 1 },
        fallbackInsets: { top, right, bottom, left },
      }),
    [width, height, fontScale, top, right, bottom, left],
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
        <TopBandContext.Provider value={null}>
          <WindowLayoutContext.Provider value={null}>
            <WindowInsetsContext.Provider value={snapshot.safeArea}>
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
  onCanDockSidebarsChange,
  children,
}: {
  probeComponent: ComponentType<GeometryProbeProps>;
  onCanDockSidebarsChange?: (canDockSidebars: boolean) => void;
  children: ReactNode;
}) {
  const [nativeEvent, setNativeEvent] = useState<NativeWindowGeometryEvent | null>(null);
  const { width, height, fontScale } = useWindowDimensions();
  const systemInsets = useSafeAreaInsets();
  const nativeEventRef = useRef<NativeWindowGeometryEvent | null>(null);
  const onCanDockChangeRef = useRef(onCanDockSidebarsChange);
  const fallbackRef = useRef({
    width,
    height,
    fontScale: fontScale || 1,
    insets: systemInsets,
  });
  useLayoutEffect(() => {
    nativeEventRef.current = nativeEvent;
    onCanDockChangeRef.current = onCanDockSidebarsChange;
    fallbackRef.current = {
      width,
      height,
      fontScale: fontScale || 1,
      insets: systemInsets,
    };
  }, [fontScale, height, nativeEvent, onCanDockSidebarsChange, systemInsets, width]);

  const onGeometryChange = useCallback((event: NativeSyntheticEvent<NativeWindowGeometryEvent>) => {
    const next = event.nativeEvent;
    if (areNativeGeometryEventsEqual(nativeEventRef.current, next)) {
      return;
    }
    nativeEventRef.current = next;
    const notify = onCanDockChangeRef.current;
    if (notify) {
      const fallback = fallbackRef.current;
      const { snapshot } = buildViewportSnapshotFromNative({
        nativeEvent: next,
        fallbackWindow: {
          width: fallback.width,
          height: fallback.height,
          fontScale: fallback.fontScale,
        },
        fallbackInsets: fallback.insets,
      });
      notify(!isPhoneShell(snapshot));
    }
    setNativeEvent(next);
  }, []);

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

  useLayoutEffect(() => {
    publishCurrentViewportSnapshot(resolved.snapshot);
    return () => {
      publishCurrentViewportSnapshot(null);
    };
  }, [resolved.snapshot]);

  const isCompact = isPhoneShell(resolved.snapshot);
  const canDockSidebars = !isCompact;

  useLayoutEffect(() => {
    onCanDockChangeRef.current?.(canDockSidebars);
  }, [canDockSidebars]);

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
              <WindowInsetsContext.Provider value={resolved.snapshot.safeArea}>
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
  onCanDockSidebarsChange,
  children,
}: {
  probeComponent: ComponentType<GeometryProbeProps> | null;
  onCanDockSidebarsChange?: (canDockSidebars: boolean) => void;
  children: ReactNode;
}) {
  if (!probeComponent) {
    return (
      <FallbackNativeViewportProvider onCanDockSidebarsChange={onCanDockSidebarsChange}>
        {children}
      </FallbackNativeViewportProvider>
    );
  }
  return (
    <AtomicNativeViewportProvider
      probeComponent={probeComponent}
      onCanDockSidebarsChange={onCanDockSidebarsChange}
    >
      {children}
    </AtomicNativeViewportProvider>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
