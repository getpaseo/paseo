import {
  parseCronExpression,
  type ParsedCronExpression,
  validateCronExpression,
} from "@getpaseo/protocol/schedule/cron-expression";
import type { ScheduleCadence } from "@getpaseo/protocol/schedule/types";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Leap years and weekdays repeat every 400 years in the Gregorian calendar.
const GREGORIAN_CYCLE_DAYS = 146_097;
const MAX_TIMEZONE_CACHE_SIZE = 256;
const MAX_CRON_CACHE_SIZE = 512;

type CronOffsetReader = (time: number) => number;

interface CompiledCronExpression {
  cron: ParsedCronExpression;
  matchingMinutes: readonly number[];
  hasWildcardDay: boolean;
  monthMask: number;
  dayOfMonthMask: number;
  dayOfWeekMask: number;
}

const offsetReaderCache = new Map<string, CronOffsetReader>();
const cronExpressionCache = new Map<string, CompiledCronExpression>();

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

function parseOffsetFromFormatted(formatted: string): number | undefined {
  const gmtIndex = formatted.indexOf("GMT");
  if (gmtIndex === -1) {
    return undefined;
  }

  const len = formatted.length;
  const signIndex = gmtIndex + 3;
  if (signIndex >= len) {
    return 0;
  }

  // longOffset formats as GMT±HH:MM[:SS]. Cron observes whole local minutes.
  const sign = formatted.charCodeAt(signIndex) === 45 ? -1 : 1;
  let i = signIndex + 1;
  let hours = 0;
  while (i < len) {
    const code = formatted.charCodeAt(i);
    if (code < 48 || code > 57) {
      break;
    }
    hours = hours * 10 + (code - 48);
    i += 1;
  }

  let minutes = 0;
  if (i < len && formatted.charCodeAt(i) === 58) {
    i += 1;
    while (i < len) {
      const code = formatted.charCodeAt(i);
      if (code < 48 || code > 57) {
        break;
      }
      minutes = minutes * 10 + (code - 48);
      i += 1;
    }
  }

  let seconds = 0;
  if (i < len && formatted.charCodeAt(i) === 58) {
    i += 1;
    while (i < len) {
      const code = formatted.charCodeAt(i);
      if (code < 48 || code > 57) {
        break;
      }
      seconds = seconds * 10 + (code - 48);
      i += 1;
    }
  }

  return Math.floor(sign * (hours * 60 + minutes + seconds / 60)) * MINUTE_MS;
}

function createCronOffsetReader(timeZone: string): CronOffsetReader {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "longOffset",
    });
    formatter.format(0);
  } catch {
    throw new Error(`Invalid cron time zone: ${timeZone}`);
  }

  return (time) => {
    const parsed = parseOffsetFromFormatted(formatter.format(time));
    if (parsed !== undefined) {
      return parsed;
    }

    const zone = formatter.formatToParts(time).find((part) => part.type === "timeZoneName")!.value;
    if (zone === "GMT") {
      return 0;
    }

    const fallback = parseOffsetFromFormatted(zone);
    if (fallback !== undefined) {
      return fallback;
    }

    // longOffset formats as GMT±HH:MM[:SS]. Cron observes whole local minutes.
    const [hours, minutes, seconds = 0] = zone.slice(4).split(":").map(Number);
    const sign = zone[3] === "-" ? -1 : 1;
    return Math.floor(sign * (hours * 60 + minutes + seconds / 60)) * MINUTE_MS;
  };
}

function getCronOffsetReader(timeZone: string): CronOffsetReader {
  const cached = offsetReaderCache.get(timeZone);
  if (cached !== undefined) {
    return cached;
  }

  const reader = createCronOffsetReader(timeZone);
  setBoundedCache(offsetReaderCache, timeZone, reader, MAX_TIMEZONE_CACHE_SIZE);
  return reader;
}

function assertValidTimeZone(timeZone: string): void {
  if (timeZone === "UTC" || offsetReaderCache.has(timeZone)) {
    return;
  }
  getCronOffsetReader(timeZone);
}

function findOffsetChange({
  start,
  end,
  offset,
  readOffset,
}: {
  start: number;
  end: number;
  offset: number;
  readOffset: CronOffsetReader;
}): number {
  // The range starts before the change and ends at or after it.
  while (end - start > MINUTE_MS) {
    const middle = Math.floor((start + end) / (2 * MINUTE_MS)) * MINUTE_MS;
    if (readOffset(middle) === offset) {
      start = middle;
    } else {
      end = middle;
    }
  }
  return end;
}

function getMatchingMinutes(cron: ParsedCronExpression): number[] {
  const minutes: number[] = [];
  for (let hour = 0; hour < 24; hour += 1) {
    if (!cron.hour.matches(hour)) {
      continue;
    }
    for (let minute = 0; minute < 60; minute += 1) {
      if (cron.minute.matches(minute)) {
        minutes.push((hour * 60 + minute) * MINUTE_MS);
      }
    }
  }
  return minutes;
}

function compileCronExpression(expression: string): CompiledCronExpression {
  const cached = cronExpressionCache.get(expression);
  if (cached !== undefined) {
    return cached;
  }

  const cron = parseCronExpression(expression);
  const matchingMinutes = getMatchingMinutes(cron);
  const hasWildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;

  let monthMask = 0;
  for (let month = 1; month <= 12; month += 1) {
    if (cron.month.matches(month)) {
      monthMask |= 1 << month;
    }
  }

  let dayOfMonthMask = 0;
  for (let dayOfMonth = 1; dayOfMonth <= 31; dayOfMonth += 1) {
    if (cron.dayOfMonth.matches(dayOfMonth)) {
      dayOfMonthMask |= 1 << (dayOfMonth - 1);
    }
  }

  let dayOfWeekMask = 0;
  for (let dayOfWeek = 0; dayOfWeek <= 6; dayOfWeek += 1) {
    if (cron.dayOfWeek.matches(dayOfWeek)) {
      dayOfWeekMask |= 1 << dayOfWeek;
    }
  }

  const compiled: CompiledCronExpression = {
    cron,
    matchingMinutes,
    hasWildcardDay,
    monthMask,
    dayOfMonthMask,
    dayOfWeekMask,
  };
  setBoundedCache(cronExpressionCache, expression, compiled, MAX_CRON_CACHE_SIZE);
  return compiled;
}

function matchesUtcDayIndex(compiled: CompiledCronExpression, dayIndex: number): boolean {
  // Howard Hinnant's civil-from-days algorithm for proleptic Gregorian UTC dates.
  const z = dayIndex + 719_468;
  const era = Math.floor(z / GREGORIAN_CYCLE_DAYS);
  const doe = z - era * GREGORIAN_CYCLE_DAYS;
  const yoe = ((doe - ((doe / 1460) | 0) + ((doe / 36_524) | 0) - ((doe / 146_096) | 0)) / 365) | 0;
  const doy = doe - (365 * yoe + (yoe >> 2) - ((yoe / 100) | 0));
  const mp = ((5 * doy + 2) / 153) | 0;
  const month = mp < 10 ? mp + 3 : mp - 9;

  if ((compiled.monthMask & (1 << month)) === 0) {
    return false;
  }

  const dayOfMonth = doy - (((153 * mp + 2) / 5) | 0) + 1;
  const dayOfWeek = (((dayIndex + 4) % 7) + 7) % 7;
  const dayOfMonthMatches = (compiled.dayOfMonthMask & (1 << (dayOfMonth - 1))) !== 0;
  const dayOfWeekMatches = (compiled.dayOfWeekMask & (1 << dayOfWeek)) !== 0;
  return compiled.hasWildcardDay
    ? dayOfMonthMatches && dayOfWeekMatches
    : dayOfMonthMatches || dayOfWeekMatches;
}

function findFirstMatchingMinute(
  matchingMinutes: readonly number[],
  minOffsetMs: number,
): number | undefined {
  const len = matchingMinutes.length;
  if (len === 0) {
    return undefined;
  }
  if (minOffsetMs <= matchingMinutes[0]) {
    return matchingMinutes[0];
  }
  if (minOffsetMs > matchingMinutes[len - 1]) {
    return undefined;
  }

  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (matchingMinutes[mid] < minOffsetMs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return matchingMinutes[lo];
}

function findMatch(
  compiled: CompiledCronExpression,
  start: number,
  end: number,
  offset: number,
): number | undefined {
  const localStart = start + offset;
  const localEnd = end + offset;
  let dayIndex = Math.floor(localStart / DAY_MS);
  for (let day = dayIndex * DAY_MS; day < localEnd; day += DAY_MS, dayIndex += 1) {
    if (matchesUtcDayIndex(compiled, dayIndex)) {
      const minute = findFirstMatchingMinute(compiled.matchingMinutes, localStart - day);
      if (minute !== undefined && day + minute < localEnd) {
        return day + minute - offset;
      }
    }
  }
  return undefined;
}

export function validateScheduleCadence(cadence: ScheduleCadence): void {
  if (cadence.type === "cron") {
    const error = validateCronExpression(cadence.expression);
    if (error) {
      throw new Error(error);
    }
    if (cadence.timezone !== undefined) {
      assertValidTimeZone(cadence.timezone);
    }
  }
}

export function computeNextRunAt(cadence: ScheduleCadence, after: Date): Date {
  if (cadence.type === "every") {
    // COMPAT(scheduleEveryMs): execute legacy persisted rolling intervals until the
    // compatibility floor reaches v0.2.0. Added in v0.2.0; remove after 2027-01-17.
    return new Date(after.getTime() + cadence.everyMs);
  }

  const compiled = compileCronExpression(cadence.expression);
  const firstMinute = (Math.floor(after.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
  const firstDayIndex = Math.floor(firstMinute / DAY_MS);
  const limitDayIndex = firstDayIndex + GREGORIAN_CYCLE_DAYS + 2;
  const readOffset =
    cadence.timezone === undefined || cadence.timezone === "UTC"
      ? undefined
      : getCronOffsetReader(cadence.timezone);

  if (!readOffset) {
    for (let dayIndex = firstDayIndex; dayIndex < limitDayIndex; dayIndex += 1) {
      if (!matchesUtcDayIndex(compiled, dayIndex)) {
        continue;
      }
      const day = dayIndex * DAY_MS;
      const start = Math.max(day, firstMinute);
      const end = day + DAY_MS;
      const minute = findFirstMatchingMinute(compiled.matchingMinutes, start - day);
      if (minute !== undefined && day + minute < end) {
        return new Date(day + minute);
      }
    }
    throw new Error(`Unable to compute next run time for cron expression: ${cadence.expression}`);
  }

  let prevMatches = matchesUtcDayIndex(compiled, firstDayIndex - 1);
  let currMatches = matchesUtcDayIndex(compiled, firstDayIndex);
  let nextMatches = matchesUtcDayIndex(compiled, firstDayIndex + 1);

  for (let dayIndex = firstDayIndex; dayIndex < limitDayIndex; dayIndex += 1) {
    // A UTC day can contain parts of the preceding and following local dates.
    if (currMatches || prevMatches || nextMatches) {
      const day = dayIndex * DAY_MS;
      const start = Math.max(day, firstMinute);
      const end = day + DAY_MS;
      const startOffset = readOffset(start);
      const endOffset = readOffset(end - MINUTE_MS);
      // IANA offset transitions are spaced more than a day apart.
      const change =
        startOffset !== endOffset
          ? findOffsetChange({ start, end: end - MINUTE_MS, offset: startOffset, readOffset })
          : end;

      const first = findMatch(compiled, start, change, startOffset);
      if (first !== undefined) {
        return new Date(first);
      }
      if (change < end) {
        const second = findMatch(compiled, change, end, endOffset);
        if (second !== undefined) {
          return new Date(second);
        }
      }
    }

    prevMatches = currMatches;
    currMatches = nextMatches;
    nextMatches = matchesUtcDayIndex(compiled, dayIndex + 2);
  }

  throw new Error(`Unable to compute next run time for cron expression: ${cadence.expression}`);
}
