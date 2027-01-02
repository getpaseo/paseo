import { useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";
import { useReducedMotion as useReducedMotionAtLaunch } from "react-native-reanimated";

// Reanimated knows the setting synchronously but only as it was at launch; React Native reports
// every later change but answers the first question asynchronously. Together they are right from
// the first render onwards.
let reducedMotionSinceLaunch: boolean | null = null;
const reducedMotionListeners = new Set<() => void>();

AccessibilityInfo.addEventListener("reduceMotionChanged", (reducedMotion) => {
  reducedMotionSinceLaunch = reducedMotion;
  for (const listener of reducedMotionListeners) listener();
});

function subscribeToReducedMotion(listener: () => void): () => void {
  reducedMotionListeners.add(listener);
  return () => reducedMotionListeners.delete(listener);
}

function getReducedMotionSinceLaunch(): boolean | null {
  return reducedMotionSinceLaunch;
}

/** Whether the system asks for reduced motion, kept current while the app runs. */
export function useReducedMotion(): boolean {
  const atLaunch = useReducedMotionAtLaunch();
  const sinceLaunch = useSyncExternalStore(
    subscribeToReducedMotion,
    getReducedMotionSinceLaunch,
    getReducedMotionSinceLaunch,
  );
  return sinceLaunch ?? atLaunch;
}
