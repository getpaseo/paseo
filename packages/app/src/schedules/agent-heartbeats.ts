import { i18n } from "@/i18n/i18next";
import { compareText } from "@/utils/collation";
import { formatTimeOfDay, localCalendarDaysBetween } from "@/utils/time";
import type { AggregatedSchedule } from "./aggregated-schedules";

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

interface DecoratedSchedule {
  schedule: AggregatedSchedule;
  nextRun: number;
}

/**
 * An agent's heartbeats: the schedules that send it prompts. They are part of how the agent is set
 * up, not work it is doing, so between runs the agent is idle and can be talked to.
 */
export function selectAgentHeartbeats(
  schedules: readonly AggregatedSchedule[],
  target: { serverId: string; agentId: string },
): AggregatedSchedule[] {
  const { serverId, agentId } = target;
  const matched: AggregatedSchedule[] = [];
  for (let i = 0; i < schedules.length; i++) {
    const schedule = schedules[i]!;
    if (
      schedule.serverId === serverId &&
      schedule.target.type === "agent" &&
      schedule.target.agentId === agentId &&
      schedule.status !== "completed"
    ) {
      matched.push(schedule);
    }
  }
  if (matched.length <= 1) return matched;

  const decorated: DecoratedSchedule[] = Array.from({ length: matched.length }, (_, i) => {
    const schedule = matched[i]!;
    return { schedule, nextRun: nextRunTime(schedule) };
  });
  decorated.sort(compareDecoratedByNextRun);
  for (let i = 0; i < decorated.length; i++) {
    matched[i] = decorated[i]!.schedule;
  }
  return matched;
}

function compareDecoratedByNextRun(left: DecoratedSchedule, right: DecoratedSchedule): number {
  if (left.nextRun !== right.nextRun) return left.nextRun - right.nextRun;
  return compareText(left.schedule.createdAt, right.schedule.createdAt);
}

function nextRunTime(schedule: AggregatedSchedule): number {
  if (schedule.status !== "active" || !schedule.nextRunAt) return Number.POSITIVE_INFINITY;
  const time = Date.parse(schedule.nextRunAt);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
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
  heartbeats: readonly AggregatedSchedule[],
): AgentHeartbeatsSummary {
  const soonest = heartbeats.find((heartbeat) => Number.isFinite(nextRunTime(heartbeat)));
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
