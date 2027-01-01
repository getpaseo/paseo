import type { StepAttemptRecord, WorkflowRunSnapshot } from "../index.js";
import type { WorkflowIR } from "../ir.js";
import type { ExpressionContext, StepEvalState } from "./expression.js";

/** The step as of `attempt`, given what its earlier attempts left behind. */
function stepState(prev: StepEvalState | undefined, attempt: StepAttemptRecord): StepEvalState {
  // A timed out attempt has no outcome or output, and still replaces an earlier attempt's.
  const reports = attempt.status === "completed" || attempt.status === "timed_out";
  let outcome = prev?.outcome;
  let outputs = prev?.outputs;
  if (reports) {
    outcome = attempt.outcome;
    outputs = attempt.output;
  }
  return {
    outcome: outcome ?? null,
    outputs: outputs ?? null,
    status: attempt.status,
    error: attempt.error ?? null,
    attempts: Math.max(prev?.attempts ?? 0, attempt.attempt),
  };
}

/**
 * The expression scope the engine evaluates a run's expressions against. Hosts that evaluate
 * workflow expressions themselves (previews, UIs) build the scope here so they see exactly what
 * the engine sees.
 *
 * `execution.id` is the attempt's execution id when evaluating inside a step attempt (step
 * inputs, prompts, outcomes), and the run id otherwise (finish outputs, published payloads).
 */
export function buildExpressionContext(
  workflow: WorkflowIR,
  run: WorkflowRunSnapshot,
  currentAttempt?: StepAttemptRecord,
): ExpressionContext {
  const stepMap: Record<string, StepEvalState> = {};
  for (const attempt of run.attempts) {
    stepMap[attempt.stepId] = stepState(stepMap[attempt.stepId], attempt);
  }

  return {
    event: run.event?.payload ?? null,
    prompt: run.event?.prompt ?? "",
    inputs: run.inputs,
    // A workflow without a `key` has one run per key, named by the run.
    run: { key: run.key ?? run.id },
    steps: stepMap,
    gate: run.lastGate ?? { choice: null, note: null, actor: null },
    values: workflow.values ?? {},
    executionId: currentAttempt?.executionId ?? run.id,
  };
}
