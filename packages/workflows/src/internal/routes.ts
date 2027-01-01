import type { JsonObject, StepIR, TransitionTargetIR, TriggerIR } from "../ir.js";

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
  on: Readonly<Record<string, TransitionTargetIR>>,
  outcome: string,
): TransitionTargetIR | undefined {
  // Own keys only, so an outcome may be called `constructor`.
  if (Object.hasOwn(on, outcome)) {
    return on[outcome];
  }
  return Object.hasOwn(on, "*") ? on["*"] : undefined;
}

/** Only gate, integration, and workflow steps can time out. */
export function timeoutRoute(step: StepIR): TransitionTargetIR | undefined {
  return "onTimeout" in step ? step.onTimeout : undefined;
}

/** Only agent, integration, and workflow steps can route errors. */
export function errorRoute(step: StepIR): TransitionTargetIR | undefined {
  return "onError" in step ? step.onError : undefined;
}

const UNTIMED_STEP_LABEL: Readonly<Record<"agent" | "sleep" | "branch", string>> = {
  agent: "an agent step",
  sleep: "a sleep step",
  branch: "a branch step",
};

export function untimedStepRefusal(kind: "agent" | "sleep" | "branch", field: string): string {
  return `${UNTIMED_STEP_LABEL[kind]} cannot time out; ${field} is for gate, integration and workflow steps`;
}

export interface StepRoute {
  /** Where the route sits in the step, named as a workflow file names it. */
  readonly path: string;
  readonly target: TransitionTargetIR;
}

/** Every place a run can go from a step: its outcome/branch routes and its engine results' routes. */
export function routesOf(step: StepIR): readonly StepRoute[] {
  const routes: StepRoute[] = [];
  if (step.kind === "branch") {
    step.cases.forEach((branchCase, index) => {
      routes.push({ path: `cases.${index}`, target: branchCase.target });
    });
    routes.push({ path: "else", target: step.else });
  } else {
    for (const [outcome, target] of Object.entries(step.on)) {
      routes.push({ path: `on.${outcome}`, target });
    }
  }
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
