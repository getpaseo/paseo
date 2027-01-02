export function formatContextPercentage(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 0,
  }).format(value / 100);
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    return `${Math.round(value / 1_000_000)}m`;
  }
  if (value >= 1_000) {
    return `${Math.round(value / 1_000)}k`;
  }
  return Math.round(value).toString();
}

export interface ContextWindowContext {
  percentage: number | null;
  usedTokens: number;
  maxTokens: number | null;
}

function isValidMaxTokens(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isValidUsedTokens(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/**
 * What the meter knows about the context window. A custom or proxied model can report the used
 * count before it reports a window size; the used count is shown on its own until the size is
 * known.
 */
export function buildContextWindowContext(
  maxTokens: number | null,
  usedTokens: number | null,
): ContextWindowContext | null {
  if (usedTokens === null || !isValidUsedTokens(usedTokens)) {
    return null;
  }
  if (maxTokens !== null && isValidMaxTokens(maxTokens)) {
    return { percentage: Math.round((usedTokens / maxTokens) * 100), maxTokens, usedTokens };
  }
  return { percentage: null, maxTokens: null, usedTokens };
}

export interface ContextWindowAccessibility {
  key:
    | "contextWindow.accessibility"
    | "contextWindow.accessibilityUsed"
    | "contextWindow.accessibilityNoData";
  options: { percentage?: number; used?: string };
}

/** The meter's accessible label: the share when known, the used count when only that is known. */
export function contextWindowAccessibilityLabel(
  context: ContextWindowContext | null,
): ContextWindowAccessibility {
  if (!context) {
    return { key: "contextWindow.accessibilityNoData", options: {} };
  }
  if (context.percentage === null) {
    return {
      key: "contextWindow.accessibilityUsed",
      options: { used: formatTokenCount(context.usedTokens) },
    };
  }
  return { key: "contextWindow.accessibility", options: { percentage: context.percentage } };
}
