import {
  toneFromUsedPct,
  windowFromUsedPct,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

/** The usage source id the built-in `plugins/claude-usage-source` registers. */
export const CLAUDE_USAGE_SOURCE_ID = "claude";

// Event window names mapped to the canonical window metadata `plugins/claude-usage-source`
// gives the same limits (UNSCOPED_WINDOWS). Model-scoped weekly limits are not in the event, so
// they keep the values of the last fetch when merged into a discovered report.
const WINDOW_SPECS: Record<
  string,
  { id: string; label: string; shortLabel: string; durationSeconds: number }
> = {
  five_hour: { id: "five_hour", label: "Session", shortLabel: "5h", durationSeconds: 5 * 3600 },
  seven_day: { id: "weekly", label: "Weekly", shortLabel: "wk", durationSeconds: 7 * 86400 },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

interface WindowSpec {
  id: string;
  label: string;
  shortLabel: string;
  durationSeconds: number;
}

function lookupWindowSpec(name: string | undefined): WindowSpec | undefined {
  return name && Object.hasOwn(WINDOW_SPECS, name) ? WINDOW_SPECS[name] : undefined;
}

function readUnifiedWindowEntry(name: string, raw: unknown): UsageWindow | null {
  const spec = lookupWindowSpec(name);
  if (!spec || !isPlainRecord(raw)) return null;
  const windowUtilization = raw.utilization;
  if (typeof windowUtilization !== "number" || !Number.isFinite(windowUtilization)) return null;
  const windowResetsAt = raw.resetsAt;
  if (!isOptionalFiniteNumber(windowResetsAt)) return null;
  return observedWindow(spec, windowUtilization, windowResetsAt);
}

/**
 * The usage windows a `rate_limit_event`'s `rate_limit_info` carries, in the Claude usage source's
 * canonical window format. Empty when the event names no utilization; null when it is not an object
 * of the expected shape at all.
 */
export function readClaudeRateLimitUsage(info: unknown): UsageWindow[] | null {
  if (!isPlainRecord(info)) return null;

  const rateLimitType = info.rateLimitType;
  if (rateLimitType !== undefined && typeof rateLimitType !== "string") return null;

  const utilization = info.utilization;
  if (!isOptionalFiniteNumber(utilization)) return null;

  const resetsAt = info.resetsAt;
  if (!isOptionalFiniteNumber(resetsAt)) return null;

  const unifiedWindows = info.unifiedWindows;
  if (unifiedWindows !== undefined && !isPlainRecord(unifiedWindows)) return null;

  const topLevelSpec = lookupWindowSpec(rateLimitType);
  if (!unifiedWindows) {
    return topLevelSpec && utilization !== undefined
      ? [observedWindow(topLevelSpec, utilization, resetsAt)]
      : [];
  }

  const windows: UsageWindow[] = [];
  for (const name in unifiedWindows) {
    if (!Object.hasOwn(unifiedWindows, name)) continue;
    const entry = readUnifiedWindowEntry(name, unifiedWindows[name]);
    if (entry) windows.push(entry);
  }

  if (topLevelSpec && utilization !== undefined && !windows.some((w) => w.id === topLevelSpec.id)) {
    windows.push(observedWindow(topLevelSpec, utilization, resetsAt));
  }

  return windows;
}

// The event reports utilization as a 0-1 fraction and resets in epoch seconds; the usage
// endpoint, and so the report, uses percent and ISO timestamps.
function observedWindow(
  spec: { id: string; label: string; shortLabel: string; durationSeconds: number },
  utilization: number,
  resetsAt: number | undefined,
): UsageWindow {
  const usedPct = Math.round(utilization * 10_000) / 100;
  return windowFromUsedPct({
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    summary: true,
    utilizationPct: usedPct,
    durationSeconds: spec.durationSeconds,
    resetsAt: resetsAt === undefined ? null : new Date(resetsAt * 1000).toISOString(),
    tone: toneFromUsedPct(usedPct),
  });
}
