const DURATION_PATTERN = /^([1-9][0-9]*)(ms|s|m|h|d)$/u;
const NON_NEGATIVE_DURATION_PATTERN = /^(0|[1-9][0-9]*)(ms|s|m|h|d)$/u;

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export type DurationInput = number | string;

function parseDurationWithPattern(
  value: DurationInput,
  fieldName: string,
  pattern: RegExp,
  allowZero: boolean,
): number {
  if (typeof value === "number") {
    const outOfBounds = allowZero ? value < 0 : value <= 0;
    if (!Number.isFinite(value) || outOfBounds) {
      const adjective = allowZero ? "non-negative" : "positive";
      throw new Error(`${fieldName} must be a ${adjective} finite number of milliseconds`);
    }
    return Math.trunc(value);
  }
  const trimmed = value.trim();
  const match = pattern.exec(trimmed);
  if (match === null) {
    const adjective = allowZero ? "non-negative" : "positive";
    throw new Error(
      `${fieldName} must be a ${adjective} duration like "30s", "15m", "2h", or "14d" (got ${JSON.stringify(value)})`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === undefined ? undefined : UNIT_MS[unit];
  if (multiplier === undefined) {
    throw new Error(`${fieldName} has unsupported unit in ${JSON.stringify(value)}`);
  }
  const total = amount * multiplier;
  const outOfBounds = allowZero ? total < 0 : total <= 0;
  if (!Number.isSafeInteger(total) || outOfBounds) {
    throw new Error(`${fieldName} is out of range: ${JSON.stringify(value)}`);
  }
  return total;
}

export function parseDurationMs(value: DurationInput, fieldName = "duration"): number {
  return parseDurationWithPattern(value, fieldName, DURATION_PATTERN, false);
}

export function parseNonNegativeDurationMs(value: DurationInput, fieldName = "duration"): number {
  return parseDurationWithPattern(value, fieldName, NON_NEGATIVE_DURATION_PATTERN, true);
}
