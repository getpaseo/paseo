import type { StepAttemptRecord, WorkflowRunSnapshot } from "../index.js";
import type { WorkflowIR } from "../ir.js";
import type { ExpressionContext, StepEvalState } from "./expression.js";

/**
 * The expression scope the engine evaluates a run's expressions against. Hosts that evaluate
 * workflow expressions themselves (previews, UIs) build the scope here so they see exactly what
 * the engine sees.
 *
 * `execution.id` is the attempt's execution id when evaluating inside a step attempt (step
 * inputs, prompts, outcomes), and the run id otherwise (branches, finish outputs).
 *
 * `steps.<id>.status` and `steps.<id>.error` always reflect the latest attempt of that step.
 * Prior `outcome` and `outputs` are preserved across failed or cancelled retry attempts so
 * callers can still read earlier results while seeing why the latest attempt failed.
 */
export function buildExpressionContext(
  workflow: WorkflowIR,
  run: WorkflowRunSnapshot,
  currentAttempt?: StepAttemptRecord,
): ExpressionContext {
  const stepMap: Record<string, StepEvalState> = {};
  for (const attempt of run.attempts) {
    const prev = stepMap[attempt.stepId];
    const attemptsCount = Math.max(prev?.attempts ?? 0, attempt.attempt);
    const status = attempt.status;
    const error = attempt.error ?? null;
    // A timed out attempt has no outcome or output, and replaces an earlier attempt's.
    if (attempt.status === "completed" || attempt.status === "timed_out") {
      stepMap[attempt.stepId] = {
        outcome: attempt.outcome ?? null,
        outputs: attempt.output ?? null,
        attempts: attemptsCount,
        status,
        error,
      };
    } else if (prev === undefined) {
      stepMap[attempt.stepId] = {
        outcome: null,
        outputs: null,
        attempts: attemptsCount,
        status,
        error,
      };
    } else {
      stepMap[attempt.stepId] = {
        ...prev,
        attempts: attemptsCount,
        status,
        error,
      };
    }
  }

  return {
    event: run.event?.payload ?? null,
    prompt: run.event?.prompt ?? "",
    inputs: run.inputs,
    run: {
      key: run.key ?? run.id,
    },
    steps: stepMap,
    gate: run.lastGate ?? { choice: null, note: null, actor: null },
    values: workflow.values ?? {},
    executionId: currentAttempt?.executionId ?? run.id,
  };
}
