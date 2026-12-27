import type { StepIR, StepLimitsIR, StepPaceIR } from "../ir.js";
import { parseDurationMs } from "./duration.js";

export const UNLIMITED_STEP_REFUSAL =
  "concurrency and pace are only supported on agent and integration steps";

export const PACE_FORMAT_REFUSAL = 'must be "<positive int> / <duration>"';

const PACE_PATTERN = /^\s*([1-9][0-9]*)\s*\/(.*)$/u;

/** Reads `"2 / 1h"`. `undefined` when it is not a pace. */
export function parsePace(value: string): StepPaceIR | undefined {
  const match = PACE_PATTERN.exec(value);
  if (match === null) {
    return undefined;
  }
  const [, max, window] = match;
  try {
    return { max: Number(max), windowMs: parseDurationMs(window!) };
  } catch {
    return undefined;
  }
}

/** What the store must enforce before this step starts, if anything. */
export function stepLimitsOf(step: StepIR): StepLimitsIR | undefined {
  if (step.kind !== "agent" && step.kind !== "integration") {
    return undefined;
  }
  const { concurrency, pace } = step;
  if (concurrency === undefined && pace === undefined) {
    return undefined;
  }
  return { concurrency, pace };
}
