import { initialWindowMetrics, type Metrics } from "react-native-safe-area-context";

export function resolveInitialNativeSafeAreaMetrics(
  metrics: Metrics | null | undefined,
): Metrics | undefined {
  return metrics ?? undefined;
}

/**
 * Supplies synchronous native safe-area metrics from `RNCSafeAreaContext.getConstants()`
 * (iOS, Android, and GPUI). Returns `undefined` when unavailable so mobile devices never
 * fall back to hardcoded zero insets.
 */
export function getInitialSafeAreaMetrics(): Metrics | undefined {
  return resolveInitialNativeSafeAreaMetrics(initialWindowMetrics);
}
