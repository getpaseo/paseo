import { createContext, useContext, useSyncExternalStore } from "react";
import { Dimensions } from "react-native";
import type { ViewportSnapshot } from "./types";
import {
  areViewportSnapshotsEqual,
  buildViewportSnapshotFromWeb,
  isCompactViewportWidth,
  ZERO_SAFE_AREA_INSETS,
} from "./viewport-model";

export const ViewportContext = createContext<ViewportSnapshot | null>(null);

/**
 * Dedicated boolean context derived synchronously from `ViewportSnapshot.width < 600`.
 * Compact-only callers subscribe here so height, inset, font-scale, occlusion, and
 * non-crossing width updates do not rerender them.
 */
export const CompactViewportContext = createContext<boolean | null>(null);

let cachedFallbackSnapshot: ViewportSnapshot | null = null;
const fallbackListeners = new Set<() => void>();
let dimensionsSubscription: { remove: () => void } | null = null;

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
  return isCompactViewportWidth(readFallbackViewportSnapshot().width);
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

/**
 * Reads the single atomic `ViewportSnapshot` published by `ViewportProvider`.
 * When rendered outside `ViewportProvider` (such as `RootErrorFallback` or isolated
 * component tests), subscribes reactively to `Dimensions` changes without adding any
 * extra listeners on the app hot path.
 */
export function useViewportSnapshot(): ViewportSnapshot {
  const snapshot = useContext(ViewportContext);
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
  const isCompact = useContext(CompactViewportContext);
  return useSyncExternalStore(
    isCompact !== null ? noopSubscribe : subscribeFallbackViewport,
    isCompact !== null ? () => isCompact : getFallbackIsCompact,
    isCompact !== null ? () => isCompact : getFallbackIsCompact,
  );
}
