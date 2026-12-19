import type { WorkflowRunSnapshot } from "../index.js";
import type { WorkflowIR } from "../ir.js";
import type { ExpressionContext, StepEvalState } from "./expression.js";

/**
 * The expression scope the engine evaluates a run's expressions against. Hosts that evaluate
 * workflow expressions themselves (previews, UIs) build the scope here so they see exactly what
 * the engine sees.
 */
export function buildExpressionContext(
  workflow: WorkflowIR,
  run: WorkflowRunSnapshot,
  executionId: string | null,
): ExpressionContext {
  const stepMap: Record<string, StepEvalState> = {};
  for (const attempt of run.attempts) {
    const prev = stepMap[attempt.stepId];
    const attemptsCount = Math.max(prev?.attempts ?? 0, attempt.attempt);
    if (attempt.status === "completed") {
      stepMap[attempt.stepId] = {
        outcome: attempt.outcome ?? null,
        outputs: attempt.output ?? null,
        attempts: attemptsCount,
      };
    } else if (prev === undefined) {
      stepMap[attempt.stepId] = {
        outcome: null,
        outputs: null,
        attempts: attemptsCount,
      };
    } else {
      stepMap[attempt.stepId] = {
        ...prev,
        attempts: attemptsCount,
      };
    }
  }

  return {
    event: run.event?.payload ?? null,
    prompt: run.event?.prompt ?? "",
    inputs: run.inputs,
    subject: {
      key: run.subjectKey ?? null,
      data: run.subjectData,
    },
    steps: stepMap,
    gate: run.lastGate ?? { choice: null, note: null, actor: null },
    values: workflow.values ?? {},
    executionId,
  };
}
