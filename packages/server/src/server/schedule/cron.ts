import {
  parseCronExpression,
  validateCronExpression,
} from "@getpaseo/protocol/schedule/cron-expression";
import type { ScheduleCadence } from "@getpaseo/protocol/schedule/types";

interface CronDateParts {
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number;
  dayOfWeek: number;
}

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

function createCronDatePartsReader(timeZone: string | undefined): (date: Date) => CronDateParts {
  if (timeZone === undefined || timeZone === "UTC") {
    return (date: Date) => ({
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dayOfMonth: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dayOfWeek: date.getUTCDay(),
    });
  }

  assertValidTimeZone(timeZone);

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

  return (date: Date) => {
    const values: Record<string, string> = {};
    for (const part of formatter.formatToParts(date)) {
      if (part.type !== "literal") {
        values[part.type] = part.value;
      }
    }

    const year = Number.parseInt(values.year, 10);
    const month = Number.parseInt(values.month, 10);
    const dayOfMonth = Number.parseInt(values.day, 10);

    return {
      minute: Number.parseInt(values.minute, 10),
      hour: Number.parseInt(values.hour, 10),
      dayOfMonth,
      month,
      dayOfWeek: new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay(),
    };
  };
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
  const readDateParts = createCronDatePartsReader(cadence.timezone);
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
  const usesUtc = cadence.timezone === undefined || cadence.timezone === "UTC";

  for (let day = firstDay; day < limit; day += DAY_MS) {
    // A time zone can shift a UTC instant into the previous or next calendar date.
    // Filter whole UTC days here, then check actual wall-clock times for DST gaps and folds.
    if (
      !matchesUtcDate(day) &&
      (usesUtc || (!matchesUtcDate(day - DAY_MS) && !matchesUtcDate(day + DAY_MS)))
    ) {
      continue;
    }

    for (let time = Math.max(day, firstMinute); time < day + DAY_MS; time += MINUTE_MS) {
      const cursor = new Date(time);
      const { minute, hour, dayOfMonth, month, dayOfWeek } = readDateParts(cursor);
      if (
        cron.minute.matches(minute) &&
        cron.hour.matches(hour) &&
        matchesDate(month, dayOfMonth, dayOfWeek)
      ) {
        return cursor;
      }
    }
  }

  throw new Error(`Unable to compute next run time for cron expression: ${cadence.expression}`);
}
