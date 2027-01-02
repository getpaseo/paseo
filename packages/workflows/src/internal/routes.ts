import type { JsonObject, StepBaseIR, StepIR, TransitionTargetIR, TriggerIR } from "../ir.js";

/** True when a trigger declares at least one filter entry. */
export function hasTriggerFilters(
  trigger: TriggerIR,
): trigger is TriggerIR & { readonly filters: JsonObject } {
  return trigger.filters !== undefined && Object.keys(trigger.filters).length > 0;
}

/** True when a trigger constrains which events of its `event` type it matches. */
export function hasTriggerConditions(trigger: TriggerIR): boolean {
  return trigger.connection !== undefined || hasTriggerFilters(trigger);
}

/** The route `on` gives an outcome: its own, else the catch-all. */
export function outcomeRoute(
  on: StepBaseIR["on"],
  outcome: string,
): TransitionTargetIR | undefined {
  // Own keys only, so an outcome may be called `constructor`.
  if (Object.hasOwn(on, outcome)) {
    return on[outcome];
  }
  return Object.hasOwn(on, "*") ? on["*"] : undefined;
}

/** Only a gate, integration or wait_workflow step can time out. */
export function timeoutRoute(step: StepIR): TransitionTargetIR | undefined {
  return "onTimeout" in step ? step.onTimeout : undefined;
}

/** Only agent and integration steps can route errors. */
export function errorRoute(step: StepIR): TransitionTargetIR | undefined {
  return "onError" in step ? step.onError : undefined;
}

export function untimedStepRefusal(kind: "agent" | "sleep", field: string): string {
  const step = kind === "agent" ? "an agent step" : "a sleep step";
  return `${step} cannot time out; ${field} is for gate, integration and wait_workflow steps`;
}

export interface StepRoute {
  /** Where the route sits in the step, named as a workflow file names it. */
  readonly path: string;
  readonly target: TransitionTargetIR;
}

/** The targets a step chooses among itself: a branch's cases, any other step's outcomes. */
function chosenRoutes(step: StepIR): StepRoute[] {
  if (step.kind !== "branch") {
    return Object.entries(step.on).map(([outcome, target]) => ({ path: `on.${outcome}`, target }));
  }
  return [
    ...step.cases.map(({ target }, index) => ({ path: `cases.${index}`, target })),
    { path: "else", target: step.else },
  ];
}

/** Every place a run can go from a step: the ones it chooses and its engine results' routes. */
export function routesOf(step: StepIR): readonly StepRoute[] {
  const routes = chosenRoutes(step);
  const engineRoutes = [
    { path: "on_timeout", target: timeoutRoute(step) },
    { path: "on_max_loops_exceeded", target: step.onMaxLoopsExceeded },
    { path: "on_error", target: errorRoute(step) },
  ];
  for (const { path, target } of engineRoutes) {
    if (target !== undefined) {
      routes.push({ path, target });
    }
  }
  return routes;
}
