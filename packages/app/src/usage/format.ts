import type { TFunction } from "i18next";
import { i18n } from "@/i18n/i18next";
import { formatTimeOfDay, localCalendarDaysBetween } from "@/utils/time";
import type { UsageDisplayAs } from "./preferences";
import type { UsageBalanceUnit, UsageReportEntry } from "./types";

const MAX_FORMATTER_CACHE_SIZE = 32;

interface LocaleCache<T> {
  defaultValue?: T;
  byLocale: Map<string, T>;
}

function createLocaleCache<T>(): LocaleCache<T> {
  return { byLocale: new Map() };
}

function getNumberFormatter(
  cache: LocaleCache<Intl.NumberFormat>,
  locale: string | undefined,
  options?: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  if (locale === undefined) {
    return (cache.defaultValue ??= new Intl.NumberFormat(undefined, options));
  }
  const existing = cache.byLocale.get(locale);
  if (existing !== undefined) return existing;
  const created = new Intl.NumberFormat(locale, options);
  if (cache.byLocale.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldest = cache.byLocale.keys().next().value;
    if (oldest !== undefined) cache.byLocale.delete(oldest);
  }
  cache.byLocale.set(locale, created);
  return created;
}

// Keyed by the current time zone too: a formatter keeps the zone it was created in, and the
// process zone can change (TZ in Node, the OS setting on a device).
function getDateTimeFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const key = `${locale ?? ""}|${timeZone}`;
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const created = new Intl.DateTimeFormat(locale, { ...options, timeZone });
  if (cache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, created);
  return created;
}

const PCT_FORMAT_OPTIONS: Intl.NumberFormatOptions = {
  style: "percent",
  maximumFractionDigits: 0,
};
const USD_SUB_DOLLAR_OPTIONS: Intl.NumberFormatOptions = {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
};
const USD_OPTIONS: Intl.NumberFormatOptions = {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
};
const COMPACT_OPTIONS: Intl.NumberFormatOptions = {
  notation: "compact",
  maximumFractionDigits: 1,
};
const DECIMAL_OPTIONS: Intl.NumberFormatOptions = {
  maximumFractionDigits: 2,
};
const SHORT_USD_COMPACT_OPTIONS: Intl.NumberFormatOptions = {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 1,
};
const SHORT_USD_INT_OPTIONS: Intl.NumberFormatOptions = {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
};
const SHORT_USD_FRAC_OPTIONS: Intl.NumberFormatOptions = {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
};
const SHORT_INT_OPTIONS: Intl.NumberFormatOptions = {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
};
const SHORT_FRAC_OPTIONS: Intl.NumberFormatOptions = {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
};
const WEEKDAY_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: "short",
};
const WEEKDAY_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
};

const pctFormatterCache = createLocaleCache<Intl.NumberFormat>();
const countFormatterCache = createLocaleCache<Intl.NumberFormat>();
const usdSubDollarFormatterCache = createLocaleCache<Intl.NumberFormat>();
const usdFormatterCache = createLocaleCache<Intl.NumberFormat>();
const compactFormatterCache = createLocaleCache<Intl.NumberFormat>();
const decimalFormatterCache = createLocaleCache<Intl.NumberFormat>();
const shortUsdCompactFormatterCache = createLocaleCache<Intl.NumberFormat>();
const shortUsdIntFormatterCache = createLocaleCache<Intl.NumberFormat>();
const shortUsdFracFormatterCache = createLocaleCache<Intl.NumberFormat>();
const shortIntFormatterCache = createLocaleCache<Intl.NumberFormat>();
const shortFracFormatterCache = createLocaleCache<Intl.NumberFormat>();
const weekdayFormatterCache = new Map<string, Intl.DateTimeFormat>();
const weekdayDateFormatterCache = new Map<string, Intl.DateTimeFormat>();

const providerUsageLabels = {
  session: { label: "Session", key: "providerUsage.labels.session" },
  weekly: { label: "Weekly", key: "providerUsage.labels.weekly" },
  monthly: { label: "Monthly", key: "providerUsage.labels.monthly" },
  code_review: { label: "Code review", key: "providerUsage.labels.codeReview" },
  credits: { label: "Credits", key: "providerUsage.labels.credits" },
  monthly_credits: { label: "Monthly credits", key: "providerUsage.labels.monthlyCredits" },
} as const;

/** The source, with the account when the report names one: "Claude (work)". */
export function formatUsageAccountName(entry: UsageReportEntry): string {
  return entry.account.label ? `${entry.sourceLabel} (${entry.account.label})` : entry.sourceLabel;
}

export function formatProviderUsageLabel(id: string, label: string, t: TFunction = i18n.t): string {
  const reviewPrefix = "Code review · ";
  if (id.startsWith("code_review:") && label.startsWith(reviewPrefix)) {
    const periodId = id.slice("code_review:".length);
    const periodLabel = label.slice(reviewPrefix.length);
    return `${t(providerUsageLabels.code_review.key)} · ${formatProviderUsageLabel(periodId, periodLabel, t)}`;
  }
  const standard =
    providerUsageLabels[id as keyof typeof providerUsageLabels] ??
    (id === "five_hour" ? providerUsageLabels.session : undefined);
  return standard?.label === label ? t(standard.key) : label;
}

export function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function formatPct(value: number, locale?: string): string {
  const resolvedLocale = locale ?? i18n.resolvedLanguage;
  return getNumberFormatter(pctFormatterCache, resolvedLocale, PCT_FORMAT_OPTIONS).format(
    clampPct(value) / 100,
  );
}

/** A localized percentage that says whether it is used or remaining. */
export function formatDisplayPct(
  value: number,
  displayAs: UsageDisplayAs,
  locale?: string,
  t: TFunction = i18n.t,
): string {
  const percentage = formatPct(value, locale);
  return displayAs === "used"
    ? t("providerUsage.values.used", { percentage })
    : t("providerUsage.values.remaining", { amount: percentage });
}

type DurationUnit = "minutes" | "hours" | "days";
interface DurationPart {
  unit: DurationUnit;
  count: number;
}
/** Two units, floored, so a countdown keeps moving: "2d 23h", "4h 59m", "37m". */
type RelativeDuration = { kind: "now" } | { kind: "remaining"; parts: DurationPart[] };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function formatCount(value: number): string {
  return getNumberFormatter(countFormatterCache, i18n.resolvedLanguage).format(value);
}

function relativeDuration(iso: string, now: number): RelativeDuration | null {
  const diffMs = new Date(iso).getTime() - now;
  if (!Number.isFinite(diffMs)) return null;
  if (diffMs <= 0) return { kind: "now" };
  const days = Math.floor(diffMs / DAY_MS);
  const hours = Math.floor((diffMs % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((diffMs % HOUR_MS) / MINUTE_MS);
  if (days === 1 && hours === 0) return remaining({ unit: "hours", count: 24 });
  if (days > 0) return remaining({ unit: "days", count: days }, { unit: "hours", count: hours });
  if (hours > 0)
    return remaining({ unit: "hours", count: hours }, { unit: "minutes", count: minutes });
  return remaining({ unit: "minutes", count: minutes });
}

/** The major unit, plus the minor one unless it is zero. */
function remaining(major: DurationPart, minor?: DurationPart): RelativeDuration {
  return { kind: "remaining", parts: minor && minor.count > 0 ? [major, minor] : [major] };
}

function formatDurationPart(part: DurationPart, t: TFunction): string {
  return t(`providerUsage.duration.${part.unit}`, {
    count: part.count,
    value: formatCount(part.count),
  });
}

function formatRelativeDuration(
  duration: Extract<RelativeDuration, { kind: "remaining" }>,
  t: TFunction,
): string {
  const [first, second] = duration.parts.map((part) => formatDurationPart(part, t));
  return second ? t("providerUsage.duration.pair", { first, second }) : first;
}

export function formatResetLabel(
  iso: string | null | undefined,
  retained = false,
  now = Date.now(),
  t: TFunction = i18n.t,
): string | null {
  if (!iso) return null;
  const rel = relativeDuration(iso, now);
  if (!rel) return null;
  if (rel.kind === "now" && retained) return t("providerUsage.timing.resetTimePassed");
  if (rel.kind === "now") return t("providerUsage.timing.resettingNow");
  return t("providerUsage.timing.resetsIn", { duration: formatRelativeDuration(rel, t) });
}

/** How long until a failed report is retried; nothing once that time has come. */
export function formatRetryLabel(iso: string, now: number, t: TFunction = i18n.t): string | null {
  const rel = relativeDuration(iso, now);
  if (rel?.kind !== "remaining") return null;
  return t("providerUsage.timing.retryingIn", { duration: formatRelativeDuration(rel, t) });
}

/** Muted inline notice shown after an explicit Refresh hits a transient deferred cooldown. */
export function formatDeferredRetryLabel(
  iso: string,
  now: number,
  t: TFunction = i18n.t,
): string | null {
  const rel = relativeDuration(iso, now);
  if (rel?.kind !== "remaining") return null;
  return t("providerUsage.timing.deferredRetry", { duration: formatRelativeDuration(rel, t) });
}

/**
 * A clock time today, a weekday for the next six calendar days, and a weekday plus date after that.
 * Names follow the app language. The clock uses the device's 12/24h preference.
 * Nothing for a time that has passed, where the countdown already says so.
 */
export function formatResetTime(
  iso: string | null | undefined,
  now = Date.now(),
  t: TFunction = i18n.t,
): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  const diffMs = at.getTime() - now;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return null;
  const time = formatTimeOfDay(at);
  const locale = i18n.resolvedLanguage;
  const dayDiff = localCalendarDaysBetween(new Date(now), at);
  if (dayDiff === 0) return time;
  if (dayDiff <= 6) {
    const weekday = getDateTimeFormatter(weekdayFormatterCache, locale, WEEKDAY_OPTIONS).format(at);
    return t("providerUsage.timing.resetsAtWeekday", { weekday, time });
  }
  const date = getDateTimeFormatter(weekdayDateFormatterCache, locale, WEEKDAY_DATE_OPTIONS).format(
    at,
  );
  return t("providerUsage.timing.resetsAtDate", { date, time });
}

export function formatRunsOutLabel(
  iso: string | null | undefined,
  now = Date.now(),
  t: TFunction = i18n.t,
): string | null {
  const time = formatResetTime(iso, now, t);
  return time ? t("providerUsage.timing.runsOutAt", { time }) : null;
}

export function formatAgo(
  iso: string | null | undefined,
  now = Date.now(),
  t: TFunction = i18n.t,
): string | null {
  if (!iso) return null;
  const diffMs = now - new Date(iso).getTime();
  if (!Number.isFinite(diffMs)) return null;
  if (diffMs < 60_000) return t("providerUsage.timing.justNow");
  const diffMinutes = Math.floor(diffMs / 60_000);
  const diffHours = Math.floor(diffMinutes / 60);
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays > 0) {
    return t("providerUsage.timing.daysAgo", {
      count: diffDays,
      value: formatCount(diffDays),
    });
  }
  if (diffHours > 0) {
    return t("providerUsage.timing.hoursAgo", {
      count: diffHours,
      value: formatCount(diffHours),
    });
  }
  return t("providerUsage.timing.minutesAgo", {
    count: diffMinutes,
    value: formatCount(diffMinutes),
  });
}

/** A balance amount as the app's language writes it: "$1,234.50", "12,345". */
export function formatAmount(
  value: number,
  unit: UsageBalanceUnit,
  locale: string | undefined = i18n.resolvedLanguage,
): string {
  switch (unit) {
    case "usd":
      // A spend under a dollar keeps the cents rounding would erase: "$0.0123".
      return value !== 0 && Math.abs(value) < 1
        ? getNumberFormatter(usdSubDollarFormatterCache, locale, USD_SUB_DOLLAR_OPTIONS).format(
            value,
          )
        : getNumberFormatter(usdFormatterCache, locale, USD_OPTIONS).format(value);
    case "tokens":
      return getNumberFormatter(compactFormatterCache, locale, COMPACT_OPTIONS).format(value);
    default:
      return getNumberFormatter(decimalFormatterCache, locale, DECIMAL_OPTIONS).format(value);
  }
}

/**
 * A balance amount in a few characters, for the sidebar: "$14", "$12.50", "$1.2K", "420", "12K".
 * Thousands are abbreviated, and whole dollars drop their cents.
 */
export function formatShortAmount(
  value: number,
  unit: UsageBalanceUnit,
  locale: string | undefined = i18n.resolvedLanguage,
): string {
  const isUsd = unit === "usd";
  if (unit === "tokens" || Math.abs(value) >= 1000) {
    return isUsd
      ? getNumberFormatter(shortUsdCompactFormatterCache, locale, SHORT_USD_COMPACT_OPTIONS).format(
          value,
        )
      : getNumberFormatter(compactFormatterCache, locale, COMPACT_OPTIONS).format(value);
  }
  const isInt = Number.isInteger(value);
  if (isUsd) {
    return isInt
      ? getNumberFormatter(shortUsdIntFormatterCache, locale, SHORT_USD_INT_OPTIONS).format(value)
      : getNumberFormatter(shortUsdFracFormatterCache, locale, SHORT_USD_FRAC_OPTIONS).format(
          value,
        );
  }
  return isInt
    ? getNumberFormatter(shortIntFormatterCache, locale, SHORT_INT_OPTIONS).format(value)
    : getNumberFormatter(shortFracFormatterCache, locale, SHORT_FRAC_OPTIONS).format(value);
}
