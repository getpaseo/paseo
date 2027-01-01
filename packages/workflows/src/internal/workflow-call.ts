import type {
  SettleWorkflowCallInput,
  StepAttemptRecord,
  StepWaitSpec,
  WorkflowRunSnapshot,
} from "../index.js";
import type { WorkflowStepIR } from "../ir.js";
import { outcomeRoute } from "./routes.js";
import { isRunOver } from "./step-ending.js";

export interface WorkflowCall {
  readonly attempt: StepAttemptRecord;
  readonly wait: Extract<StepWaitSpec, { readonly kind: "workflow" }>;
}

/** The call the run's current step is waiting on. */
export function findWorkflowCall(run: WorkflowRunSnapshot): WorkflowCall | undefined {
  for (const attempt of run.attempts) {
    const { wait } = attempt;
    if (
      attempt.stepId === run.currentState &&
      attempt.status === "waiting" &&
      wait?.kind === "workflow"
    ) {
      return { attempt, wait };
    }
  }
  return undefined;
}

/**
 * How the call ends, given the run it waits on: an outcome the step maps completes it, and anything
 * else fails it. `undefined` while that run is still going.
 */
export function readCallResult(
  step: WorkflowStepIR,
  target: WorkflowRunSnapshot | undefined,
): SettleWorkflowCallInput["attempt"] | undefined {
  const callee = `workflow "${step.workflow}"`;
  if (target === undefined) {
    return { status: "failed", error: `called ${callee} failed: its run no longer exists` };
  }
  if (!isRunOver(target.status)) {
    return undefined;
  }
  if (target.status === "failed" || target.status === "cancelled") {
    const reason = target.terminalReason ?? "no reason given";
    return { status: "failed", error: `called ${callee} ${target.status}: ${reason}` };
  }
  const outcome = target.finishOutcome;
  if (outcome === undefined) {
    const error = `called ${callee} ${target.status}, but its store recorded no finishOutcome`;
    return { status: "failed", error };
  }
  if (outcomeRoute(step.on, outcome) === undefined) {
    return { status: "failed", error: `unhandled outcome "${outcome}" from ${callee}` };
  }
  return { status: "completed", outcome, output: target.terminalOutputs };
}
