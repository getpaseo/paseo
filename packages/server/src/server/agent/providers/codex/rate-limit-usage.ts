import {
  balanceToneFromRemaining,
  toneFromUsedPct,
  windowFromReportedDuration,
  type UsageBalance,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

/** The usage source id the built-in `plugins/codex-usage-source` registers. */
export const CODEX_USAGE_SOURCE_ID = "codex";

export interface ObservedCodexUsage {
  windows: UsageWindow[];
  balances: UsageBalance[];
  planLabel?: string;
}

const DECIMAL_BALANCE_RE = /^-?\d+(?:\.\d+)?$/u;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullishFiniteNumber(value: unknown): value is number | null | undefined {
  return value === undefined || value === null || isFiniteNumber(value);
}

function isNullishString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function epochSecondsToIso(seconds: number | null | undefined): string | null {
  if (seconds == null) return null;
  // A finite but out-of-range epoch (e.g. 1e18) would make toISOString() throw RangeError
  // and abort the whole usage observation; drop the timestamp instead.
  const ms = seconds * 1000;
  const date = new Date(ms);
  return Number.isFinite(ms) && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function readSlotWindow(
  raw: unknown,
  isPrimary: boolean,
  scope: { id: string; label: string } | undefined,
  summary: boolean,
): UsageWindow | null {
  if (!isPlainRecord(raw)) return null;
  const usedPercent = raw.usedPercent;
  if (!isFiniteNumber(usedPercent)) return null;
  const windowDurationMins = raw.windowDurationMins;
  if (!isNullishFiniteNumber(windowDurationMins)) return null;
  const resetsAt = raw.resetsAt;
  if (!isNullishFiniteNumber(resetsAt)) return null;

  const durationSeconds = windowDurationMins != null ? windowDurationMins * 60 : null;
  const usedPct = clampPct(usedPercent);
  return windowFromReportedDuration({
    durationSeconds,
    unknown: {
      id: isPrimary ? "unknown_primary" : "unknown_secondary",
      label: isPrimary ? "Primary limit" : "Secondary limit",
      shortLabel: "",
    },
    scope,
    summary,
    utilizationPct: usedPct,
    resetsAt: epochSecondsToIso(resetsAt),
    tone: toneFromUsedPct(usedPct),
  });
}

function readIndividualLimitWindow(raw: unknown): UsageWindow | null {
  if (!isPlainRecord(raw)) return null;
  const rawUsedPercent = raw.usedPercent;
  if (!isNullishFiniteNumber(rawUsedPercent)) return null;
  const rawRemainingPercent = raw.remainingPercent;
  if (!isNullishFiniteNumber(rawRemainingPercent)) return null;
  const rawResetsAt = raw.resetsAt;
  if (!isNullishFiniteNumber(rawResetsAt)) return null;

  let usedPct: number | undefined;
  if (rawUsedPercent != null) {
    usedPct = clampPct(rawUsedPercent);
  } else if (rawRemainingPercent != null) {
    usedPct = clampPct(100 - clampPct(rawRemainingPercent));
  }
  if (usedPct === undefined) return null;
  const remainingPct = rawRemainingPercent != null ? clampPct(rawRemainingPercent) : 100 - usedPct;
  return {
    id: "individual_limit",
    label: "Individual spend limit",
    summary: true,
    usedPct,
    remainingPct,
    resetsAt: epochSecondsToIso(rawResetsAt),
    tone: toneFromUsedPct(usedPct),
  };
}

function readCreditsBalance(raw: unknown): UsageBalance | null {
  if (!isPlainRecord(raw)) return null;
  const rawBalance = raw.balance;
  if (rawBalance == null) return null;

  let balance: number;
  if (typeof rawBalance === "number") {
    if (!Number.isFinite(rawBalance)) return null;
    balance = rawBalance;
  } else if (typeof rawBalance === "string") {
    const trimmed = rawBalance.trim();
    if (trimmed.length === 0) return null;
    // Decimal only: Number("0x10") and Number("1e3") would silently rescale a credit balance.
    balance = DECIMAL_BALANCE_RE.test(trimmed) ? Number(trimmed) : NaN;
  } else {
    return null;
  }
  if (!Number.isFinite(balance)) return null;
  return {
    id: "credits",
    label: "Credits",
    remaining: balance,
    unit: "credits",
    tone: balanceToneFromRemaining(balance),
  };
}

/**
 * Parses a Codex `account/rateLimits/updated` snapshot into the canonical window, balance, and plan
 * shape produced by `plugins/codex-usage-source`. Returns null when the payload is not an object.
 */
export function readCodexRateLimitUsage(snapshot: unknown): ObservedCodexUsage | null {
  if (!isPlainRecord(snapshot)) return null;

  const rawLimitId = snapshot.limitId;
  if (!isNullishString(rawLimitId)) return null;
  const rawLimitName = snapshot.limitName;
  if (!isNullishString(rawLimitName)) return null;
  const rawPlanType = snapshot.planType;
  if (!isNullishString(rawPlanType)) return null;

  const limitId = rawLimitId?.trim() || null;
  const limitName = rawLimitName?.trim() || null;
  const isDefaultBucket = !limitId || limitId === "codex";
  const scope = isDefaultBucket
    ? undefined
    : { id: `limit:${encodeURIComponent(limitId)}`, label: limitName || limitId };

  const windows: UsageWindow[] = [];
  const primary = readSlotWindow(snapshot.primary, true, scope, isDefaultBucket);
  if (primary) windows.push(primary);
  const secondary = readSlotWindow(snapshot.secondary, false, scope, isDefaultBucket);
  if (secondary) windows.push(secondary);
  const individual = readIndividualLimitWindow(snapshot.individualLimit);
  if (individual) windows.push(individual);

  const credit = readCreditsBalance(snapshot.credits);
  const balances = credit ? [credit] : [];
  const planLabel = rawPlanType?.trim() || undefined;
  return { windows, balances, ...(planLabel ? { planLabel } : {}) };
}
