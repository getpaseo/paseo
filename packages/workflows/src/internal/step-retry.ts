import {
  WorkflowValidationError,
  type StepIR,
  type StepRetryBackoffStrategy,
  type StepRetryIR,
  type WorkflowIR,
} from "../ir.js";
import type { StepAttemptRecord } from "../index.js";

export const UNRETRYABLE_STEP_REFUSAL =
  "retry and on_error are only supported on agent and integration steps";

export const DEFAULT_RETRY_BACKOFF_MS = 30_000;
export const DEFAULT_RETRY_STRATEGY: StepRetryBackoffStrategy = "exponential";
export const STEP_RETRY_BACKOFF_REASON = "step_retry_backoff";

export function isRetryBackoffStrategy(value: unknown): value is StepRetryBackoffStrategy {
  return value === "fixed" || value === "exponential";
}

export function stepRetryOf(step: StepIR): StepRetryIR | undefined {
  if (step.kind !== "agent" && step.kind !== "integration") {
    return undefined;
  }
  return step.retry;
}

/**
 * Delay before the retry following `failureNumber` (1 after the first failure, 2 after the second,
 * etc.). Exponential growth uses factor 2, capped by `maxBackoffMs` when configured.
 */
export function computeBackoffMs(retry: StepRetryIR, failureNumber: number): number {
  if (retry.strategy === "fixed" || retry.backoffMs === 0) {
    return retry.backoffMs;
  }
  const raw = retry.backoffMs * 2 ** (failureNumber - 1);
  if (retry.maxBackoffMs !== undefined) {
    return Math.min(raw, retry.maxBackoffMs);
  }
  return Number.isSafeInteger(raw) ? raw : Number.MAX_SAFE_INTEGER;
}

/**
 * Counts consecutive `failed` attempts of `stepId` at the tail of `attempts`.
 * Stops as soon as another step ran or `stepId` ended with a non-failed status, so each visit to a
 * looping step gets a fresh retry budget.
 */
export function trailingStepFailures(
  attempts: readonly StepAttemptRecord[],
  stepId: string,
): number {
  let count = 0;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const attempt = attempts[i]!;
    if (attempt.stepId !== stepId || attempt.status !== "failed") {
      break;
    }
    count += 1;
  }
  return count;
}

/** Throws when the workflow uses step retry, for a store that cannot park retry attempts. */
export function refuseUnsupportedStepRetry(workflow: WorkflowIR): void {
  const issues = Object.entries(workflow.states)
    .filter(([, step]) => stepRetryOf(step) !== undefined)
    .map(([id]) => ({
      path: `states.${id}`,
      message: "the workflow store does not support step retry",
    }));
  if (issues.length > 0) {
    throw new WorkflowValidationError(issues);
  }
}

export function isErrorRetryable(error: unknown): boolean {
  return (
    typeof error !== "object" ||
    error === null ||
    (error as { readonly retryable?: unknown }).retryable !== false
  );
}
