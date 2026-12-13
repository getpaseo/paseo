import { formatPct } from "./format";
import { displayPercent } from "./model";
import type { UsageDisplayAs } from "./preferences";
import type { UsageReportEntry } from "./types";

/**
 * The reports of the accounts a provider's agents run under, as the host reported them. A custom
 * provider matches only the accounts its own launch environment found.
 */
export function reportsForProvider(
  reports: readonly UsageReportEntry[],
  providerId: string,
): UsageReportEntry[] {
  return reports.filter((entry) =>
    // COMPAT(usageReportProviders): added in v0.21.3, remove after 2027-06-13. Older hosts send no
    // `providers`; a built-in provider's source shares its ID, so match on that.
    entry.providers ? entry.providers.includes(providerId) : entry.sourceId === providerId,
  );
}

/**
 * One line naming each window of the provider's accounts, e.g. "5h 4% · wk 83%", under the user's
 * used/remaining preference. Empty when no account has a reading to show.
 */
export function providerUsageSummary(
  reports: readonly UsageReportEntry[],
  displayAs: UsageDisplayAs,
  locale?: string,
): string {
  const parts: string[] = [];
  for (const entry of reports) {
    if (entry.report.status !== "available") continue;
    const windows = entry.report.windows.filter((window) => window.summary);
    for (const window of windows.length > 0 ? windows : entry.report.windows) {
      const percent = displayPercent(window, displayAs);
      if (percent == null) continue;
      const name = window.shortLabel ?? window.label;
      const value = formatPct(percent, locale);
      parts.push(name ? `${name} ${value}` : value);
    }
  }
  return parts.join(" · ");
}
