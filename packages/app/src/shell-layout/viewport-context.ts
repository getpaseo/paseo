import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { Dimensions, useWindowDimensions } from "react-native";
import type { EdgeInsets } from "react-native-safe-area-context";
import type { ViewportSnapshot } from "./types";
import {
  areViewportSnapshotsEqual,
  buildViewportSnapshotFromWeb,
  isPhoneShell,
  ZERO_SAFE_AREA_INSETS,
} from "./viewport-model";

export const ViewportContext = createContext<ViewportSnapshot | null>(null);

/**
 * Dedicated boolean context derived synchronously from `ViewportSnapshot.width < 600`.
 * Compact-only callers subscribe here so height, inset, font-scale, occlusion, and
 * non-crossing width updates do not rerender them.
 */
export const CompactViewportContext = createContext<boolean | null>(null);

/**
 * Separate frozen context lane used inside `ShellLayoutFreezeBoundary`.
 * React 19 lazy context propagation walks past shadowed inner providers of the same Context
 * object when an outer provider changes; reading a distinct Context inside the freeze boundary
 * keeps retained offscreen subtrees completely isolated from outer viewport/shell updates.
 */
export const FreezeBoundaryActiveContext = createContext<boolean>(false);
export const FrozenViewportContext = createContext<ViewportSnapshot | null>(null);
export const FrozenCompactViewportContext = createContext<boolean | null>(null);

let cachedFallbackSnapshot: ViewportSnapshot | null = null;
let publishedViewportSnapshot: ViewportSnapshot | null = null;
const fallbackListeners = new Set<() => void>();
let dimensionsSubscription: { remove: () => void } | null = null;

/** Publishes the active provider's latest atomic snapshot for imperative non-hook readers. */
export function publishCurrentViewportSnapshot(snapshot: ViewportSnapshot | null): void {
  publishedViewportSnapshot = snapshot;
}

/** Reads the latest viewport snapshot synchronously without subscribing a component to updates. */
export function readCurrentViewportSnapshot(): ViewportSnapshot {
  return publishedViewportSnapshot ?? readFallbackViewportSnapshot();
}

export function readFallbackViewportSnapshot(): ViewportSnapshot {
  const { width, height, fontScale } = Dimensions.get("window");
  const next = buildViewportSnapshotFromWeb({
    width,
    height,
    fontScale: fontScale || 1,
    safeArea: ZERO_SAFE_AREA_INSETS,
  });
  if (cachedFallbackSnapshot && areViewportSnapshotsEqual(cachedFallbackSnapshot, next)) {
    return cachedFallbackSnapshot;
  }
  cachedFallbackSnapshot = next;
  return next;
}

function getFallbackIsCompact(): boolean {
  return isPhoneShell(readFallbackViewportSnapshot());
}

export function subscribeFallbackViewport(listener: () => void): () => void {
  fallbackListeners.add(listener);
  if (dimensionsSubscription === null) {
    dimensionsSubscription = Dimensions.addEventListener("change", () => {
      for (const notify of fallbackListeners) {
        notify();
      }
    });
  }
  return () => {
    fallbackListeners.delete(listener);
    if (fallbackListeners.size === 0 && dimensionsSubscription !== null) {
      dimensionsSubscription.remove();
      dimensionsSubscription = null;
    }
  };
}

function noopSubscribe(): () => void {
  return () => {};
}

export interface WindowDimensionsSnapshot {
  readonly width: number;
  readonly height: number;
  readonly fontScale: number;
}

/**
 * Tracks window dimensions and safe area in one hook, preserving snapshot identity when the
 * caller allocates a fresh `safeArea` object with unchanged insets. On the non-atomic Dimensions
 * path, `onCanDockSidebarsChange` runs from `useLayoutEffect` so width and horizontal insets are
 * always paired consistently before promoting compact sheets.
 */
export function useDimensionsViewport({
  safeArea,
  onCanDockSidebarsChange,
  buildSnapshot,
}: {
  safeArea: EdgeInsets;
  onCanDockSidebarsChange?: (canDockSidebars: boolean) => void;
  buildSnapshot: (window: WindowDimensionsSnapshot, safeArea: EdgeInsets) => ViewportSnapshot;
}): { snapshot: ViewportSnapshot; isCompact: boolean } {
  const { width, height, fontScale } = useWindowDimensions();
  const { top, right, bottom, left } = safeArea;
  const onCanDockChangeRef = useRef(onCanDockSidebarsChange);
  useLayoutEffect(() => {
    onCanDockChangeRef.current = onCanDockSidebarsChange;
  }, [onCanDockSidebarsChange]);

  const memoizedSafeArea = useMemo<EdgeInsets>(
    () => ({ top, right, bottom, left }),
    [top, right, bottom, left],
  );
  const snapshot = useMemo(
    () => buildSnapshot({ width, height, fontScale: fontScale || 1 }, memoizedSafeArea),
    [buildSnapshot, fontScale, height, memoizedSafeArea, width],
  );
  const isCompact = isPhoneShell(snapshot);

  useLayoutEffect(() => {
    publishCurrentViewportSnapshot(snapshot);
    return () => {
      publishCurrentViewportSnapshot(null);
    };
  }, [snapshot]);

  useLayoutEffect(() => {
    onCanDockChangeRef.current?.(!isCompact);
  }, [isCompact]);

  return { snapshot, isCompact };
}

/**
 * Reads the single atomic `ViewportSnapshot` published by `ViewportProvider`.
 * When rendered outside `ViewportProvider` (such as `RootErrorFallback` or isolated
 * component tests), subscribes reactively to `Dimensions` changes without adding any
 * extra listeners on the app hot path.
 */
export function useViewportSnapshot(): ViewportSnapshot {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const snapshot = useContext(insideFreezeBoundary ? FrozenViewportContext : ViewportContext);
  return useSyncExternalStore(
    snapshot !== null ? noopSubscribe : subscribeFallbackViewport,
    snapshot !== null ? () => snapshot : readFallbackViewportSnapshot,
    snapshot !== null ? () => snapshot : readFallbackViewportSnapshot,
  );
}

/**
 * Subscribes strictly to the boolean `width < 600` flag from `ViewportProvider` (with a
 * reactive `Dimensions` fallback outside `ViewportProvider`), avoiding rerenders when
 * unrelated viewport properties change.
 */
export function useIsCompactViewport(): boolean {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const isCompact = useContext(
    insideFreezeBoundary ? FrozenCompactViewportContext : CompactViewportContext,
  );
  return useSyncExternalStore(
    isCompact !== null ? noopSubscribe : subscribeFallbackViewport,
    isCompact !== null ? () => isCompact : getFallbackIsCompact,
    isCompact !== null ? () => isCompact : getFallbackIsCompact,
  );
}
