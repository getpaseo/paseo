import { createContext, useContext } from "react";
import { Dimensions } from "react-native";
import type { ViewportSnapshot } from "./types";
import {
  areViewportSnapshotsEqual,
  buildViewportSnapshotFromWeb,
  ZERO_SAFE_AREA_INSETS,
} from "./viewport-model";

export const ViewportContext = createContext<ViewportSnapshot | null>(null);

let cachedFallbackSnapshot: ViewportSnapshot | null = null;

function readFallbackViewportSnapshot(): ViewportSnapshot {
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

/**
 * Reads the single atomic `ViewportSnapshot` published by `ViewportProvider`.
 * Falls back to current window dimensions when rendered outside `ViewportProvider`
 * (for example, isolated component tests) without adding per-consumer `Dimensions`
 * subscriptions on the app hot path.
 */
export function useViewportSnapshot(): ViewportSnapshot {
  const snapshot = useContext(ViewportContext);
  if (snapshot !== null) return snapshot;
  return readFallbackViewportSnapshot();
}
