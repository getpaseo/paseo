import { useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";
import { useReducedMotion as useReducedMotionAtLaunch } from "react-native-reanimated";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";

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
 * What a running indicator does right now.
 *
 * - `moving`: it runs.
 * - `held`: nobody is watching it: it is in a retained panel that is not showing, in an app that is in
 *   the background, or in a window that does not have focus. It runs nothing and keeps its place, so
 *   it continues from there when it is seen again. A panel slides into view before it counts as
 *   showing, and an indicator that dropped to its resting frame would jump when the slide ends.
 * - `resting`: the system asks for reduced motion. It draws its resting frame and runs nothing.
 */
export type IndicatorMotion = "moving" | "held" | "resting";

export function useIndicatorMotion(): IndicatorMotion {
  const panelActive = useRetainedPanelActive();
  const appActive = useAppActivelyVisible();
  const reducedMotion = useReducedMotion();
  if (reducedMotion) return "resting";
  return panelActive && appActive ? "moving" : "held";
}
