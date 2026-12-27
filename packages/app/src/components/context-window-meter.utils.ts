/** An empty context is a valid 0%. An unavailable reading has no percentage. */
export function getContextPercentage(
  maxTokens: number | null,
  usedTokens: number | null,
): number | null {
  if (
    maxTokens == null ||
    usedTokens == null ||
    !Number.isFinite(maxTokens) ||
    !Number.isFinite(usedTokens) ||
    maxTokens <= 0 ||
    usedTokens < 0
  )
    return null;
  const percentage = (usedTokens / maxTokens) * 100;
  return Number.isFinite(percentage) ? percentage : null;
}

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
