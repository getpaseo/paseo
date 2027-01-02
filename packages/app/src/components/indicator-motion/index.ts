import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useReducedMotion } from "@/hooks/use-reduced-motion";

/**
 * What a running indicator does right now.
 *
 * - `moving`: it runs.
 * - `held`: nobody can see it, in a retained panel that is not showing or in an app that is in the
 *   background. It runs nothing and keeps its place, so it continues from there when it is seen
 *   again. A panel slides into view before it counts as showing, and an indicator that dropped to
 *   its resting frame would jump when the slide ends.
 * - `resting`: the system asks for reduced motion. It draws its resting frame and runs nothing.
 */
export type IndicatorMotion = "moving" | "held" | "resting";

export function useIndicatorMotion(): IndicatorMotion {
  const panelActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const reducedMotion = useReducedMotion();
  if (reducedMotion) return "resting";
  return panelActive && appVisible ? "moving" : "held";
}
