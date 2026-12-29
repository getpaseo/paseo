import type { Metrics } from "react-native-safe-area-context";

/**
 * Matches Expo Router's synchronous web initial metrics using the current viewport size so
 * the root `SafeAreaProvider` mounts children on render 1 without an extra DOM-probe commit.
 * `NativeSafeAreaProvider` still updates insets after commit if CSS `env(safe-area-inset-*)`
 * is non-zero.
 */
export function getInitialSafeAreaMetrics(): Metrics {
  const width = typeof window !== "undefined" ? window.innerWidth : 0;
  const height = typeof window !== "undefined" ? window.innerHeight : 0;
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 0, left: 0, right: 0, bottom: 0 },
  };
}
