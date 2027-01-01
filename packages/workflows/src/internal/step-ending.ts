import type {
  TerminalWorkflowRunStatus,
  WorkflowRunSnapshot,
  WorkflowRunStatus,
} from "../index.js";
import type { FinishTargetIR, JsonObject, WorkflowIR } from "../ir.js";
import { buildExpressionContext } from "./expression-context.js";
import { evaluateExprMap } from "./expression.js";
import { resolveTransition, type StepEnding } from "./machine.js";

const OVER: ReadonlySet<WorkflowRunStatus> = new Set([
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
]);

/** An ended run is final: nothing moves it again. */
export function isRunOver(status: WorkflowRunStatus): status is TerminalWorkflowRunStatus {
  return OVER.has(status);
}

/** What a run ends with, in the shape the store records it. */
export interface RunEnd {
  readonly status: TerminalWorkflowRunStatus;
  readonly finishOutcome?: string;
  readonly terminalReason?: string;
  readonly terminalOutputs?: JsonObject;
}

export type AfterStep =
  /** The run is paused or over, so the step's ending moves nothing. */
  | { readonly kind: "hold" }
  | { readonly kind: "continue"; readonly stateId: string }
  | { readonly kind: "end"; readonly end: RunEnd };

/** Where a run goes once a step has ended. Decides only: the caller writes it. */
export function decideAfterStep(
  workflow: WorkflowIR,
  run: WorkflowRunSnapshot,
  stepId: string,
  ending: StepEnding,
): AfterStep {
  if (run.status === "paused" || isRunOver(run.status)) {
    return { kind: "hold" };
  }
  const resolution = resolveTransition(workflow.states, stepId, ending, run.loopCounts);
  switch (resolution.kind) {
    case "next":
      return { kind: "continue", stateId: resolution.stateId };
    case "unhandled":
      return { kind: "end", end: { status: "failed", terminalReason: resolution.reason } };
    case "finish":
      return { kind: "end", end: runEndOf(workflow, run, resolution.target) };
  }
}

function runEndOf(workflow: WorkflowIR, run: WorkflowRunSnapshot, target: FinishTargetIR): RunEnd {
  if (target.finish === "failed") {
    return { status: "failed", terminalReason: target.reason };
  }
  const status = target.finish === "success" ? "succeeded" : "skipped";
  let terminalOutputs;
  if (target.outputs !== undefined) {
    terminalOutputs = evaluateExprMap(target.outputs, buildExpressionContext(workflow, run));
  }
  return {
    status,
    finishOutcome: target.outcome ?? target.finish,
    terminalReason: target.reason,
    terminalOutputs,
  };
}
