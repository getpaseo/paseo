import { useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";
import { useReducedMotion as useReducedMotionAtLaunch } from "react-native-reanimated";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";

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

function useReducedMotion(): boolean {
  const atLaunch = useReducedMotionAtLaunch();
  const sinceLaunch = useSyncExternalStore(
    subscribeToReducedMotion,
    getReducedMotionSinceLaunch,
    getReducedMotionSinceLaunch,
  );
  return sinceLaunch ?? atLaunch;
}

/**
 * Whether a running indicator may move right now. It holds still when the system asks for reduced
 * motion, and while nobody can see it: in a retained panel that is not showing, or in an app that
 * is in the background.
 *
 * An indicator that is not moving draws its resting frame and runs nothing.
 */
export function useIndicatorMotion(): boolean {
  const panelActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const reducedMotion = useReducedMotion();
  return panelActive && appVisible && !reducedMotion;
}
