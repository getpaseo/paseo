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

function assertValidTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
  } catch {
    throw new Error(`Invalid cron time zone: ${timeZone}`);
  }
}

function createCronOffsetReader(timeZone: string): (time: number) => number {
  assertValidTimeZone(timeZone);

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  });

  return (time) => {
    const zone = formatter.formatToParts(time).find((part) => part.type === "timeZoneName")!.value;
    if (zone === "GMT") {
      return 0;
    }

    // longOffset formats as GMT±HH:MM[:SS]. Cron observes whole local minutes.
    const [hours, minutes, seconds = 0] = zone.slice(4).split(":").map(Number);
    const sign = zone[3] === "-" ? -1 : 1;
    return Math.floor(sign * (hours * 60 + minutes + seconds / 60)) * MINUTE_MS;
  };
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
  readOffset: (time: number) => number;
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

  const cron = parseCronExpression(cadence.expression);
  const hasWildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;
  const matchesDate = (month: number, dayOfMonth: number, dayOfWeek: number): boolean => {
    const dayOfMonthMatches = cron.dayOfMonth.matches(dayOfMonth);
    const dayOfWeekMatches = cron.dayOfWeek.matches(dayOfWeek);
    const dayMatches = hasWildcardDay
      ? dayOfMonthMatches && dayOfWeekMatches
      : dayOfMonthMatches || dayOfWeekMatches;
    return cron.month.matches(month) && dayMatches;
  };

  const matchesUtcDate = (time: number): boolean => {
    const date = new Date(time);
    return matchesDate(date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay());
  };

  const firstMinute = (Math.floor(after.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
  const firstDay = Math.floor(firstMinute / DAY_MS) * DAY_MS;
  const limit = firstDay + (GREGORIAN_CYCLE_DAYS + 2) * DAY_MS;
  const readOffset =
    cadence.timezone === undefined || cadence.timezone === "UTC"
      ? undefined
      : createCronOffsetReader(cadence.timezone);
  const matchingMinutes = getMatchingMinutes(cron);

  const findMatch = (start: number, end: number, offset: number): number | undefined => {
    const localStart = start + offset;
    const localEnd = end + offset;
    for (let day = Math.floor(localStart / DAY_MS) * DAY_MS; day < localEnd; day += DAY_MS) {
      if (matchesUtcDate(day)) {
        const minute = matchingMinutes.find((value) => day + value >= localStart);
        if (minute !== undefined && day + minute < localEnd) {
          return day + minute - offset;
        }
      }
    }
    return undefined;
  };

  for (let day = firstDay; day < limit; day += DAY_MS) {
    // A UTC day can contain parts of the preceding and following local dates.
    if (
      !matchesUtcDate(day) &&
      (!readOffset || (!matchesUtcDate(day - DAY_MS) && !matchesUtcDate(day + DAY_MS)))
    ) {
      continue;
    }

    const start = Math.max(day, firstMinute);
    const end = day + DAY_MS;
    const startOffset = readOffset?.(start) ?? 0;
    const endOffset = readOffset?.(end - MINUTE_MS) ?? 0;
    // IANA offset transitions are spaced more than a day apart.
    const change =
      readOffset && startOffset !== endOffset
        ? findOffsetChange({ start, end: end - MINUTE_MS, offset: startOffset, readOffset })
        : end;

    const first = findMatch(start, change, startOffset);
    if (first !== undefined) {
      return new Date(first);
    }
    if (change < end) {
      const second = findMatch(change, end, endOffset);
      if (second !== undefined) {
        return new Date(second);
      }
    }
  }

  throw new Error(`Unable to compute next run time for cron expression: ${cadence.expression}`);
}
