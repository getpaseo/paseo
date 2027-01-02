import type { NormalizedIntegrationEvent } from "../index.js";
import type { InputSpecIR, JsonValue, TriggerIR, WorkflowIR } from "../ir.js";
import {
  conflictPolicyRefusal,
  mergeConflictPolicy,
  type CallConflictPolicyIR,
  type ConflictPolicy,
} from "./conflict-policy.js";
import { evaluateCompleteString, evaluateExprMap, type ExpressionContext } from "./expression.js";

/** The workflow cannot start from what it was given. Nothing was changed. */
export class WorkflowStartError extends Error {
  readonly workflowId: string;

  constructor(workflowId: string, message: string) {
    super(`workflow "${workflowId}" cannot start: ${message}`);
    this.name = "WorkflowStartError";
    this.workflowId = workflowId;
  }
}

/** Everything a new run is made of. */
export interface WorkflowStart {
  readonly workflowId: string;
  readonly initialState: string;
  readonly inputs: Readonly<Record<string, JsonValue>>;
  /** Absent when the workflow has no `key`. */
  readonly key?: string;
  readonly onConflict: ConflictPolicy;
}

export interface ResolveWorkflowStartInput {
  /** The trigger of the workflow that is starting it. */
  readonly trigger: TriggerIR;
  readonly event?: NormalizedIntegrationEvent;
  /** Passed by the caller. These win over the trigger's `inputs` mapping. */
  readonly inputs?: Readonly<Record<string, JsonValue>>;
  /** A `kind: workflow` step's override of `success`. */
  readonly onConflict?: CallConflictPolicyIR;
}

/**
 * Turns a trigger into the run it would start: inputs, key and conflict rules. The engine starts
 * every run through this, and hosts that accept runs themselves call it too.
 */
export function resolveWorkflowStart(
  workflow: WorkflowIR,
  start: ResolveWorkflowStartInput,
): WorkflowStart {
  const refuse = (message: string): never => {
    throw new WorkflowStartError(workflow.id, message);
  };
  const read = <Value>(what: string, evaluate: () => Value): Value => {
    try {
      return evaluate();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return refuse(`${what}: ${reason}`);
    }
  };

  const mapped = read("inputs", () => mapInputs(workflow, start));
  const inputs = { ...mapped, ...start.inputs };
  for (const [name, spec] of Object.entries(workflow.inputs ?? {})) {
    applyInputSpec(inputs, name, spec);
    if (spec.required === true && isMissing(inputs, name)) {
      refuse(`missing required input "${name}"`);
    }
    const value = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
    const unusable = inputRefusal(value, spec);
    if (unusable !== undefined) {
      refuse(`input "${name}" ${unusable}`);
    }
  }

  const keyExpression = workflow.key;
  let key: string | undefined;
  if (keyExpression !== undefined) {
    const scope = startScope(workflow, start.event, inputs);
    key = read("key", () => evaluateCompleteString(keyExpression, scope));
  }

  const onConflict = mergeConflictPolicy(
    workflow.onConflict,
    start.trigger.onConflict,
    start.onConflict,
  );
  const refusal = conflictPolicyRefusal(onConflict);
  if (refusal !== undefined) {
    refuse(refusal);
  }

  return {
    workflowId: workflow.id,
    initialState: start.trigger.next,
    inputs,
    ...(key === undefined ? {} : { key }),
    onConflict,
  };
}

/** A mapping that reads nothing from the event leaves the input to its default. */
function mapInputs(
  workflow: WorkflowIR,
  start: ResolveWorkflowStartInput,
): Record<string, JsonValue> {
  const provided = start.inputs ?? {};
  const triggerInputs = start.trigger.inputs;
  if (triggerInputs === undefined) {
    return {};
  }
  const unprovided = Object.fromEntries(
    Object.entries(triggerInputs).filter(([name]) => !Object.hasOwn(provided, name)),
  );
  const scope = startScope(workflow, start.event, provided);
  const mapped = evaluateExprMap(unprovided, scope);
  return Object.fromEntries(Object.entries(mapped).filter(([, value]) => value !== null));
}

function applyInputSpec(inputs: Record<string, JsonValue>, name: string, spec: InputSpecIR): void {
  const missing = spec.required === true ? isMissing(inputs, name) : !Object.hasOwn(inputs, name);
  if (missing && spec.default !== undefined) {
    inputs[name] = spec.default;
  }
}

/** Why an input's value does not fit its declaration. An input without a value fits any. */
function inputRefusal(value: JsonValue | undefined, spec: InputSpecIR): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== spec.type) {
    return `must be a ${spec.type}, got ${JSON.stringify(value)}`;
  }
  const { choices } = spec;
  if (choices !== undefined && !choices.some((choice) => choice === value)) {
    const allowed = choices.map((choice) => JSON.stringify(choice)).join(", ");
    return `must be one of: ${allowed}; got ${JSON.stringify(value)}`;
  }
  return undefined;
}

function isMissing(inputs: Readonly<Record<string, JsonValue>>, name: string): boolean {
  return !Object.hasOwn(inputs, name) || inputs[name] === null || inputs[name] === undefined;
}

/** What expressions can read before the run exists. */
function startScope(
  workflow: WorkflowIR,
  event: NormalizedIntegrationEvent | undefined,
  inputs: Readonly<Record<string, JsonValue>>,
): ExpressionContext {
  return {
    event: event?.payload ?? null,
    prompt: event?.prompt ?? "",
    inputs,
    run: { key: null },
    steps: {},
    gate: { choice: null, note: null, actor: null },
    values: workflow.values ?? {},
    executionId: null,
  };
}
