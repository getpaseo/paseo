import type { StepIR, TransitionTargetIR } from "../ir.js";

export interface StepRoute {
  /** Where the route sits in the step, named as a workflow file names it. */
  readonly path: string;
  readonly target: TransitionTargetIR;
}

/** Every place a run can go from a step: its outcomes' routes and its engine results' routes. */
export function routesOf(step: StepIR): readonly StepRoute[] {
  const routes: StepRoute[] = Object.entries(step.on).map(([outcome, target]) => ({
    path: `on.${outcome}`,
    target,
  }));
  const engineRoutes = [
    { path: "on_timeout", target: step.onTimeout },
    { path: "on_skipped", target: step.onSkipped },
    { path: "on_max_loops_exceeded", target: step.onMaxLoopsExceeded },
  ];
  for (const { path, target } of engineRoutes) {
    if (target !== undefined) {
      routes.push({ path, target });
    }
  }
  return routes;
}
