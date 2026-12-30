import type { IntegrationRegistry, IntegrationStepSpec, WorkflowIntegration } from "../index.js";
import type { AgentStepIR, StepIR, WorkflowValidationIssue } from "../ir.js";
import { createIntegrationRegistry } from "./integration-registry.js";
import { outcomeRoute } from "./routes.js";

export type IntegrationLookup = (integrationId: string) => WorkflowIntegration | undefined;

export function toIntegrationLookup(
  integrations: IntegrationRegistry | readonly WorkflowIntegration[] | undefined,
): IntegrationLookup {
  if (integrations === undefined) {
    return () => undefined;
  }
  const registry = "get" in integrations ? integrations : createIntegrationRegistry(integrations);
  return (id) => registry.get(id);
}

function agentOutcomes(step: AgentStepIR): readonly string[] {
  return orOk((step.outcomes ?? []).map((outcome) => outcome.id));
}

export function integrationOutcomes(spec: IntegrationStepSpec): readonly string[] {
  return orOk(spec.outcomes);
}

/** The outcome a step ends with, or why what was reported cannot be one. */
export type OutcomeCheck = { readonly outcome: string } | { readonly refusal: string };

export function checkOutcome(
  stepId: string,
  allowed: readonly string[],
  reported: string | undefined,
): OutcomeCheck {
  if (reported !== undefined && allowed.includes(reported)) {
    return { outcome: reported };
  }
  return { refusal: `step "${stepId}": outcome must be one of: ${allowed.join(", ")}` };
}

/** A step that declares no outcomes has nothing to ask the agent for. */
export function checkAgentOutcome(step: AgentStepIR, reported: string | undefined): OutcomeCheck {
  const outcome = step.outcomes === undefined ? (reported ?? "ok") : reported;
  return checkOutcome(step.id, agentOutcomes(step), outcome);
}

export function validateOutcomeRoutes(
  step: StepIR,
  integrations: IntegrationLookup,
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  if (step.kind === "agent") {
    issues.push(...validateDeclaredNames(step));
  }

  const outcomes = outcomesOf(step, integrations);
  if (outcomes === undefined) {
    return [...issues, ...validateOpenRoutes(step)];
  }

  const report = (path: string, message: string): void => {
    issues.push({ path: `states.${step.id}.${path}`, message: `step "${step.id}": ${message}` });
  };
  for (const key of Object.keys(step.on)) {
    if (key !== "*" && !outcomes.includes(key)) {
      report(`on.${key}`, `"${key}" is not a declared outcome${engineRouteHint(step, key)}`);
    }
  }
  for (const outcome of outcomes) {
    if (outcomeRoute(step.on, outcome) === undefined) {
      report("on", `outcome "${outcome}" has no route`);
    }
  }
  return issues;
}

/** A step that declares no outcomes has one. */
function orOk(outcomes: readonly string[]): readonly string[] {
  return outcomes.length === 0 ? ["ok"] : outcomes;
}

/** Every outcome the step can report, or `undefined` when that is only known at runtime. */
function outcomesOf(step: StepIR, integrations: IntegrationLookup): readonly string[] | undefined {
  switch (step.kind) {
    case "agent":
      return agentOutcomes(step);
    case "integration": {
      const spec = integrations(step.integration)?.steps?.[step.step];
      return spec === undefined ? undefined : integrationOutcomes(spec);
    }
    case "gate":
      return step.choices.map((choice) => choice.id);
    case "sleep":
      return ["done"];
    case "wait_workflow":
      // Read from the payload the other workflow publishes.
      return undefined;
  }
}

function validateDeclaredNames(step: AgentStepIR): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const report = (message: string): void => {
    issues.push({
      path: `states.${step.id}.outcomes`,
      message: `step "${step.id}": ${message}`,
    });
  };
  const seen = new Set<string>();
  for (const { id } of step.outcomes ?? []) {
    if (id === "*") {
      report('"*" is the catch-all route, not an outcome name');
    }
    if (seen.has(id)) {
      report(`duplicate outcome "${id}"`);
    }
    seen.add(id);
  }
  return issues;
}

/**
 * With an open set of outcomes, `on.timeout` or `on.skipped` may be a real outcome. A step that
 * can time out or be skipped, routes that key, and leaves the engine route empty was written for
 * the old shape.
 */
function validateOpenRoutes(step: StepIR): WorkflowValidationIssue[] {
  const oldShapes = [
    {
      key: "timeout",
      applies: "timeoutMs" in step && step.timeoutMs !== undefined && step.onTimeout === undefined,
      fix: "route a timeout with on_timeout",
    },
    {
      key: "skipped",
      applies: step.when !== undefined && step.onSkipped === undefined,
      fix: "route a skipped step with on_skipped",
    },
  ];
  return oldShapes
    .filter(({ key, applies }) => applies && step.on[key] !== undefined)
    .map(({ key, fix }) => ({
      path: `states.${step.id}.on.${key}`,
      message: `step "${step.id}": "on" routes outcomes; ${fix}`,
    }));
}

const ENGINE_ROUTE_HINTS = new Map([
  ["timeout", "route a timeout with on_timeout"],
  ["skipped", "route a skipped step with on_skipped"],
  ["max_loops_exceeded", "route the loop limit with on_max_loops_exceeded"],
  ["error", "route errors with on_error"],
]);

function engineRouteHint(step: StepIR, key: string): string {
  const canTimeOut = step.kind !== "agent" && step.kind !== "sleep";
  if (key === "timeout" && !canTimeOut) {
    return "";
  }
  if (key === "error" && step.kind !== "agent" && step.kind !== "integration") {
    return "";
  }
  const hint = ENGINE_ROUTE_HINTS.get(key);
  return hint === undefined ? "" : `; ${hint}`;
}
