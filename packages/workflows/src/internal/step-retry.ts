import {
  WorkflowValidationError,
  type StepIR,
  type StepRetryBackoffStrategy,
  type StepRetryIR,
  type WorkflowIR,
} from "../ir.js";
import type { StepAttemptRecord } from "../index.js";
import { parseNonNegativeDurationMs, type DurationInput } from "./duration.js";

export const UNRETRYABLE_STEP_REFUSAL = "retry is only supported on agent and integration steps";

export const UNERRORABLE_STEP_REFUSAL =
  "on_error is only supported on agent, integration, and workflow steps";

export const DEFAULT_RETRY_BACKOFF_MS = 30_000;
export const DEFAULT_RETRY_STRATEGY: StepRetryBackoffStrategy = "exponential";
export const STEP_RETRY_BACKOFF_REASON = "step_retry_backoff";

export function isRetryBackoffStrategy(value: unknown): value is StepRetryBackoffStrategy {
  return value === "fixed" || value === "exponential";
}

export interface RawStepRetryInput {
  readonly max: unknown;
  readonly backoff: unknown;
  readonly strategy: unknown;
  readonly maxBackoff: unknown;
  /** Label used in error messages and field paths (e.g. `"max_backoff"` or `"maxBackoff"`). */
  readonly maxBackoffField: "max_backoff" | "maxBackoff";
  readonly stepId: string;
}

export type StepRetryParseResult =
  | { readonly ok: true; readonly retry: StepRetryIR }
  | {
      readonly ok: false;
      readonly field: "max" | "backoff" | "strategy" | "max_backoff" | "maxBackoff";
      readonly message: string;
    };

/** Shared validation and normalization for both YAML and DSL retry policies. */
export function normalizeStepRetry(input: RawStepRetryInput): StepRetryParseResult {
  const { max, backoff, strategy, maxBackoff, maxBackoffField, stepId } = input;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1) {
    return {
      ok: false,
      field: "max",
      message: `step "${stepId}": retry.max must be a positive integer`,
    };
  }
  const resolvedStrategy = strategy === undefined ? DEFAULT_RETRY_STRATEGY : strategy;
  if (!isRetryBackoffStrategy(resolvedStrategy)) {
    return {
      ok: false,
      field: "strategy",
      message: `step "${stepId}": retry.strategy must be "fixed" or "exponential"`,
    };
  }
  const parseField = (
    raw: unknown,
    field: "backoff" | "max_backoff" | "maxBackoff",
  ):
    | { readonly ok: true; readonly ms: number }
    | { readonly ok: false; readonly message: string } => {
    if (typeof raw !== "string" && typeof raw !== "number") {
      return {
        ok: false,
        message: `step "${stepId}": retry.${field} must be a non-negative duration string or number of ms`,
      };
    }
    try {
      return {
        ok: true,
        ms: parseNonNegativeDurationMs(raw as DurationInput, `${stepId}.retry.${field}`),
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  };

  let backoffMs = DEFAULT_RETRY_BACKOFF_MS;
  if (backoff !== undefined) {
    const parsed = parseField(backoff, "backoff");
    if (!parsed.ok) {
      return { ok: false, field: "backoff", message: parsed.message };
    }
    backoffMs = parsed.ms;
  }

  let maxBackoffMs: number | undefined;
  if (maxBackoff !== undefined) {
    const parsed = parseField(maxBackoff, maxBackoffField);
    if (!parsed.ok) {
      return { ok: false, field: maxBackoffField, message: parsed.message };
    }
    maxBackoffMs = parsed.ms;
  }

  if (maxBackoffMs !== undefined && maxBackoffMs < backoffMs) {
    return {
      ok: false,
      field: maxBackoffField,
      message: `step "${stepId}": retry.max_backoff must be >= retry.backoff`,
    };
  }

  const retry: StepRetryIR =
    maxBackoffMs === undefined
      ? { max, backoffMs, strategy: resolvedStrategy }
      : { max, backoffMs, strategy: resolvedStrategy, maxBackoffMs };
  return { ok: true, retry };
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
 * Counts consecutive `failed` attempts of `stepId` within the current loop visit at the tail of
 * `attempts`. Stops when another step ran, a non-failed status appeared, or `attempt.attempt`
 * (the loop visit number) changed — so each visit to a looping step, including a direct `on_error`
 * self-loop, gets a fresh retry budget.
 */
export function trailingStepFailures(
  attempts: readonly StepAttemptRecord[],
  stepId: string,
): number {
  let count = 0;
  let visitNumber: number | undefined;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const attempt = attempts[i]!;
    if (attempt.stepId !== stepId || attempt.status !== "failed") {
      break;
    }
    if (visitNumber === undefined) {
      visitNumber = attempt.attempt;
    } else if (attempt.attempt !== visitNumber) {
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
