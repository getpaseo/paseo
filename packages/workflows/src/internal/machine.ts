import type { FinishTargetIR, StepIR, TransitionTargetIR, WorkflowValidationIssue } from "../ir.js";
import { errorRoute, outcomeRoute, routesOf, timeoutRoute } from "./routes.js";

/**
 * Validate transition targets and bounded-cycle safety:
 * 1. Every `{ next }` target must refer to an existing state.
 * 2. Every cycle in the state graph must contain at least one state that sets
 *    `maxLoops >= 1` AND declares `onMaxLoopsExceeded`.
 *    (Graph-theoretically equivalent to: removing all loop-guarded states yields a DAG.)
 * 3. A loop-guarded state's `onMaxLoopsExceeded` route cannot target itself.
 */
export function validateStateGraph(
  states: Readonly<Record<string, StepIR>>,
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const stateIds = new Set(Object.keys(states));

  for (const [stateId, step] of Object.entries(states)) {
    for (const { path, target } of routesOf(step)) {
      if ("next" in target && !stateIds.has(target.next)) {
        issues.push({
          path: `states.${stateId}.${path}`,
          message: `transition target "${target.next}" does not exist in states`,
        });
      }
    }

    const exceeded = step.onMaxLoopsExceeded;
    if (exceeded !== undefined && "next" in exceeded && exceeded.next === stateId) {
      issues.push({
        path: `states.${stateId}.on_max_loops_exceeded`,
        message: `on_max_loops_exceeded on "${stateId}" cannot target itself`,
      });
    }
  }

  // States that guard any cycle passing through them.
  const guarded = new Set<string>();
  for (const [stateId, step] of Object.entries(states)) {
    if (
      step.maxLoops !== undefined &&
      step.maxLoops >= 1 &&
      step.onMaxLoopsExceeded !== undefined
    ) {
      guarded.add(stateId);
    }
  }

  // Check whether the subgraph induced by unguarded states contains any cycle.
  const unguardedCycle = findCycle(states, stateIds, (id) => !guarded.has(id));
  if (unguardedCycle !== undefined) {
    issues.push({
      path: `states.${unguardedCycle[0]}`,
      message:
        `unguarded cycle detected (${unguardedCycle.join(" -> ")}): ` +
        "at least one state in every cycle must declare both maxLoops and onMaxLoopsExceeded",
    });
  }

  return issues;
}

/** A way a step ends that the engine decides. It is not an outcome. */
export type EngineResult = "timed_out" | "max_loops_exceeded" | "error";

export type StepEnding = { readonly outcome: string } | { readonly engineResult: EngineResult };

export type TransitionResolution =
  | { readonly kind: "next"; readonly stateId: string }
  | { readonly kind: "finish"; readonly target: FinishTargetIR }
  | { readonly kind: "unhandled"; readonly reason: string };

/**
 * Pure transition resolver: an outcome routes through its `on` key or `*`, an engine result
 * through its own field. If the target state would exceed its `maxLoops` budget, route through
 * the target's `onMaxLoopsExceeded`.
 */
export function resolveTransition(
  states: Readonly<Record<string, StepIR>>,
  currentStateId: string,
  ending: StepEnding,
  loopCounts: Readonly<Record<string, number>>,
): TransitionResolution {
  const currentStep = states[currentStateId];
  const target = currentStep === undefined ? undefined : routeFor(currentStep, ending);
  if (target === undefined) {
    return { kind: "unhandled", reason: unhandledReason(currentStateId, ending) };
  }

  return followTarget(states, target, loopCounts, new Set());
}

/** Pure resolver for an explicit `TransitionTargetIR` (used by `branch` and direct routes). */
export function resolveTransitionTarget(
  states: Readonly<Record<string, StepIR>>,
  target: TransitionTargetIR,
  loopCounts: Readonly<Record<string, number>>,
): TransitionResolution {
  return followTarget(states, target, loopCounts, new Set());
}

function routeFor(step: StepIR, ending: StepEnding): TransitionTargetIR | undefined {
  if ("outcome" in ending) {
    if (step.kind === "branch") {
      return undefined;
    }
    return outcomeRoute(step.on, ending.outcome);
  }
  switch (ending.engineResult) {
    case "timed_out":
      return timeoutRoute(step);
    case "max_loops_exceeded":
      return step.onMaxLoopsExceeded;
    case "error":
      return errorRoute(step);
  }
}

function unhandledReason(stepId: string, ending: StepEnding): string {
  if ("outcome" in ending) {
    return `unhandled outcome "${ending.outcome}" on step "${stepId}"`;
  }
  switch (ending.engineResult) {
    case "timed_out":
      return `step "${stepId}" timed out and has no on_timeout route`;
    case "max_loops_exceeded":
      return `step "${stepId}" reached its loop limit and has no on_max_loops_exceeded route`;
    case "error":
      return `step "${stepId}" failed and has no on_error route`;
  }
}

function followTarget(
  states: Readonly<Record<string, StepIR>>,
  target: TransitionTargetIR,
  loopCounts: Readonly<Record<string, number>>,
  visited: Set<string>,
): TransitionResolution {
  if ("finish" in target) {
    return { kind: "finish", target };
  }
  const nextStep = states[target.next];
  if (nextStep === undefined) {
    return { kind: "unhandled", reason: `unknown state "${target.next}"` };
  }

  const executedCount = loopCounts[nextStep.id] ?? 0;
  if (nextStep.maxLoops !== undefined && executedCount >= nextStep.maxLoops) {
    const exceededTarget = nextStep.onMaxLoopsExceeded;
    if (exceededTarget === undefined || visited.has(nextStep.id)) {
      const ending = { engineResult: "max_loops_exceeded" } as const;
      return { kind: "unhandled", reason: unhandledReason(nextStep.id, ending) };
    }
    visited.add(nextStep.id);
    return followTarget(states, exceededTarget, loopCounts, visited);
  }

  return { kind: "next", stateId: nextStep.id };
}

function findCycle(
  states: Readonly<Record<string, StepIR>>,
  stateIds: ReadonlySet<string>,
  include: (stateId: string) => boolean,
): string[] | undefined {
  // 0 = unvisited, 1 = visiting (on stack), 2 = visited
  const color = new Map<string, number>();
  const stack: string[] = [];

  const dfs = (nodeId: string): string[] | undefined => {
    color.set(nodeId, 1);
    stack.push(nodeId);

    const step = states[nodeId];
    if (step !== undefined) {
      for (const { target } of routesOf(step)) {
        if (!("next" in target)) {
          continue;
        }
        const nextId = target.next;
        if (!stateIds.has(nextId) || !include(nextId)) {
          continue;
        }
        const nextColor = color.get(nextId) ?? 0;
        if (nextColor === 1) {
          const cycleStart = stack.indexOf(nextId);
          return [...stack.slice(cycleStart), nextId];
        }
        if (nextColor === 0) {
          const found = dfs(nextId);
          if (found !== undefined) {
            return found;
          }
        }
      }
    }

    stack.pop();
    color.set(nodeId, 2);
    return undefined;
  };

  for (const stateId of Object.keys(states)) {
    if (!include(stateId)) {
      continue;
    }
    if ((color.get(stateId) ?? 0) === 0) {
      const found = dfs(stateId);
      if (found !== undefined) {
        return found;
      }
    }
  }

  return undefined;
}
