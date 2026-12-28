import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { i18n } from "@/i18n/i18next";
import { formatTimeOfDay, localCalendarDaysBetween } from "@/utils/time";

/** Whether a schedule belongs to `agentId` as a live (non-completed) heartbeat pill. */
export function isVisibleAgentHeartbeat(schedule: ScheduleSummary, agentId: string): boolean {
  return (
    schedule.target.type === "agent" &&
    schedule.target.agentId === agentId &&
    schedule.status !== "completed"
  );
}

const MAX_FORMATTER_CACHE_SIZE = 32;

interface LocaleCache<T> {
  defaultValue?: T;
  byLocale: Map<string, T>;
}

function createLocaleCache<T>(): LocaleCache<T> {
  return { byLocale: new Map() };
}

function getDateTimeFormatter(
  cache: LocaleCache<Intl.DateTimeFormat>,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  if (locale === undefined) {
    return (cache.defaultValue ??= new Intl.DateTimeFormat(undefined, options));
  }
  const existing = cache.byLocale.get(locale);
  if (existing !== undefined) return existing;
  const created = new Intl.DateTimeFormat(locale, options);
  if (cache.byLocale.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldest = cache.byLocale.keys().next().value;
    if (oldest !== undefined) cache.byLocale.delete(oldest);
  }
  cache.byLocale.set(locale, created);
  return created;
}

const WEEKDAY_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: "short",
};
const DAY_MONTH_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
};

const weekdayFormatterCache = createLocaleCache<Intl.DateTimeFormat>();
const dayMonthFormatterCache = createLocaleCache<Intl.DateTimeFormat>();

/**
 * An agent's heartbeats within one host's schedules: the schedules that send it prompts. They are
 * part of how the agent is set up, not work it is doing, so between runs the agent is idle and can
 * be talked to.
 */
export function selectAgentHeartbeats<T extends ScheduleSummary>(
  schedules: readonly T[],
  agentId: string,
): T[] {
  const matching = schedules
    .filter((schedule) => isVisibleAgentHeartbeat(schedule, agentId))
    .map((schedule) => ({ schedule, nextRun: nextRunTime(schedule) }));
  matching.sort((left, right) =>
    left.nextRun !== right.nextRun
      ? left.nextRun - right.nextRun
      : left.schedule.createdAt.localeCompare(right.schedule.createdAt) ||
        left.schedule.id.localeCompare(right.schedule.id),
  );
  return matching.map(({ schedule }) => schedule);
}

function nextRunTime(schedule: ScheduleSummary): number {
  if (schedule.status !== "active" || !schedule.nextRunAt) return Number.POSITIVE_INFINITY;
  const time = Date.parse(schedule.nextRunAt);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

export function isPastHeartbeatRunTime(nextRunAt: string | null, now: Date = new Date()): boolean {
  if (!nextRunAt) return false;
  const time = Date.parse(nextRunAt);
  return !Number.isNaN(time) && time <= now.getTime();
}

export function visibleHeartbeatNextRunAt(
  nextRunAt: string | null,
  options: { hidePast?: boolean; now?: Date } = {},
): string | null {
  if (!nextRunAt) return null;
  if (options.hidePast && isPastHeartbeatRunTime(nextRunAt, options.now)) return null;
  return nextRunAt;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Delay in milliseconds until the soonest future run time expires, capped to a 32-bit timer.
 * Used while offline/stale so an idle pill re-renders once a cached run time passes.
 */
export function nextHeartbeatExpiryDelayMs(
  heartbeats: readonly ScheduleSummary[],
  now: Date = new Date(),
): number | null {
  const nowMs = now.getTime();
  let soonest: number | null = null;
  for (const heartbeat of heartbeats) {
    const time = nextRunTime(heartbeat);
    if (Number.isFinite(time) && time > nowMs && (soonest === null || time < soonest)) {
      soonest = time;
    }
  }
  return soonest === null ? null : Math.min(soonest - nowMs + 1, MAX_TIMEOUT_MS);
}

export interface AgentHeartbeatsSummary {
  count: number;
  /** Every heartbeat is paused. */
  paused: boolean;
  /** The soonest run among active heartbeats, when the host has named one. */
  nextRunAt: string | null;
}

/** Expects heartbeats from {@link selectAgentHeartbeats}, which puts the soonest run first. */
export function summarizeAgentHeartbeats(
  heartbeats: readonly ScheduleSummary[],
  options: { hidePastNextRun?: boolean; now?: Date } = {},
): AgentHeartbeatsSummary {
  const soonest = heartbeats.find(
    (heartbeat) =>
      Number.isFinite(nextRunTime(heartbeat)) &&
      (!options.hidePastNextRun || !isPastHeartbeatRunTime(heartbeat.nextRunAt, options.now)),
  );
  return {
    count: heartbeats.length,
    paused: heartbeats.every((heartbeat) => heartbeat.status === "paused"),
    nextRunAt: soonest?.nextRunAt ?? null,
  };
}

/**
 * When a heartbeat runs next: "8:00 AM" later today, "Wed 8:00 AM" within the week,
 * "14 Dec, 8:00 AM" after that. Names follow the app language; the clock follows the device's
 * 12/24h preference.
 */
export function formatHeartbeatRunTime(date: Date, now: Date = new Date()): string {
  const time = formatTimeOfDay(date);
  const daysAhead = localCalendarDaysBetween(now, date);
  if (daysAhead <= 0) return time;
  const locale = i18n.resolvedLanguage;
  if (daysAhead < 7) {
    const weekday = getDateTimeFormatter(weekdayFormatterCache, locale, WEEKDAY_OPTIONS).format(
      date,
    );
    return `${weekday} ${time}`;
  }
  const day = getDateTimeFormatter(dayMonthFormatterCache, locale, DAY_MONTH_OPTIONS).format(date);
  return `${day}, ${time}`;
}
