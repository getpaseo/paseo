import { describe, expect, test } from "vitest";
import { computeNextRunAt, validateScheduleCadence } from "./cron.js";

describe("schedule cron cadence", () => {
  test("computes the next every cadence from the provided timestamp", () => {
    const next = computeNextRunAt(
      { type: "every", everyMs: 5 * 60_000 },
      new Date("2026-01-01T00:00:00.000Z"),
    );

    expect(next.toISOString()).toBe("2026-01-01T00:05:00.000Z");
  });

  test("computes the next cron minute match in UTC", () => {
    const next = computeNextRunAt(
      { type: "cron", expression: "15 9 * * 1-5" },
      new Date("2026-01-05T09:14:30.000Z"),
    );

    expect(next.toISOString()).toBe("2026-01-05T09:15:00.000Z");
  });

  test("matches either restricted day field", () => {
    const next = computeNextRunAt(
      { type: "cron", expression: "0 9 1 * 1" },
      new Date("2026-10-17T00:00:00.000Z"),
    );

    expect(next.toISOString()).toBe("2026-10-19T09:00:00.000Z");
  });

  test.each([
    ["0 9 1 * 1", "2026-10-30T10:00:00.000Z", "2026-11-01T09:00:00.000Z"],
    ["0 9 1 * *", "2026-10-17T00:00:00.000Z", "2026-11-01T09:00:00.000Z"],
    ["0 9 * * 1", "2026-10-17T00:00:00.000Z", "2026-10-19T09:00:00.000Z"],
    ["0 9 */2 * 1", "2026-10-19T09:00:00.000Z", "2026-11-09T09:00:00.000Z"],
    ["0 9 1-31 * 1", "2026-10-17T00:00:00.000Z", "2026-10-17T09:00:00.000Z"],
    ["0 9 1,15 * 5", "2026-10-17T00:00:00.000Z", "2026-10-23T09:00:00.000Z"],
  ])("honors day-field semantics for %s", (expression, after, expected) => {
    const next = computeNextRunAt({ type: "cron", expression }, new Date(after));

    expect(next.toISOString()).toBe(expected);
  });

  test("matches either restricted day field in the schedule's time zone", () => {
    const next = computeNextRunAt(
      { type: "cron", expression: "0 9 1 * 1", timezone: "America/New_York" },
      new Date("2026-10-17T00:00:00.000Z"),
    );

    expect(next.toISOString()).toBe("2026-10-19T13:00:00.000Z");
  });

  test("computes timezone cron matches at the requested wall-clock time", () => {
    const winter = computeNextRunAt(
      { type: "cron", expression: "0 9 * * 1-5", timezone: "America/New_York" },
      new Date("2026-01-05T13:59:30.000Z"),
    );
    const summer = computeNextRunAt(
      { type: "cron", expression: "0 9 * * 1-5", timezone: "America/New_York" },
      new Date("2026-07-06T12:59:30.000Z"),
    );

    expect(winter.toISOString()).toBe("2026-01-05T14:00:00.000Z");
    expect(summer.toISOString()).toBe("2026-07-06T13:00:00.000Z");
  });

  test("keeps repeated fall-back wall-clock matches distinct", () => {
    const first = computeNextRunAt(
      { type: "cron", expression: "30 1 1 11 *", timezone: "America/New_York" },
      new Date("2026-11-01T05:29:30.000Z"),
    );
    const second = computeNextRunAt(
      { type: "cron", expression: "30 1 1 11 *", timezone: "America/New_York" },
      first,
    );

    expect(first.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(second.toISOString()).toBe("2026-11-01T06:30:00.000Z");
  });

  test.each([
    ["0 0 */31 4 1", "2030-04-01T00:00:00.000Z", "2041-04-01T00:00:00.000Z"],
    ["0 0 29 2 */7", "2032-02-29T00:00:00.000Z", "2060-02-29T00:00:00.000Z"],
    ["0 0 29 2 */7", "2088-02-29T00:00:00.000Z", "2128-02-29T00:00:00.000Z"],
  ])("advances sparse cron %s after %s", (expression, firstRun, nextRun) => {
    const cadence = { type: "cron", expression, timezone: "UTC" } as const;

    expect(computeNextRunAt(cadence, new Date(firstRun)).toISOString()).toBe(nextRun);
  });

  test("finds a leap day beyond the following year", () => {
    const next = computeNextRunAt(
      { type: "cron", expression: "0 0 29 2 *" },
      new Date("2026-10-17T00:00:00.000Z"),
    );

    expect(next.toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  test.each([
    ["2028-02-29T00:00:00.000Z", "2032-02-29T00:00:00.000Z"],
    ["2096-02-29T00:00:00.000Z", "2104-02-29T00:00:00.000Z"],
  ])("finds the next leap day after %s", (after, expected) => {
    const next = computeNextRunAt({ type: "cron", expression: "0 0 29 2 *" }, new Date(after));

    expect(next.toISOString()).toBe(expected);
  });

  test.each([
    ["America/New_York", "2028-02-29T05:00:00.000Z"],
    ["Pacific/Kiritimati", "2028-02-28T10:00:00.000Z"],
  ])("finds leap-day midnight in %s", (timezone, expected) => {
    const next = computeNextRunAt(
      { type: "cron", expression: "0 0 29 2 *", timezone },
      new Date("2026-10-17T00:00:00.000Z"),
    );

    expect(next.toISOString()).toBe(expected);
  });

  test("rejects a recurring daylight-saving gap", () => {
    const expression = "30 2 8-14 3 */7";

    expect(() =>
      computeNextRunAt(
        { type: "cron", expression, timezone: "America/New_York" },
        new Date("2026-01-01T00:00:00.000Z"),
      ),
    ).toThrow(`Unable to compute next run time for cron expression: ${expression}`);
  });

  test("skips a missing annual wall-clock time during daylight saving time", () => {
    const next = computeNextRunAt(
      { type: "cron", expression: "30 2 14 3 *", timezone: "America/New_York" },
      new Date("2026-03-14T06:30:00.000Z"),
    );

    expect(next.toISOString()).toBe("2028-03-14T06:30:00.000Z");
  });

  test.each([
    ["Pacific/Kiritimati", "2026-12-30T23:59:00.000Z", "2026-12-31T10:00:00.000Z"],
    ["Etc/GMT+12", "2026-12-31T23:59:00.000Z", "2027-01-01T12:00:00.000Z"],
  ])("keeps the first local minute when skipping months in %s", (timezone, after, expected) => {
    const next = computeNextRunAt(
      { type: "cron", expression: "0 0 1 1 *", timezone },
      new Date(after),
    );

    expect(next.toISOString()).toBe(expected);
  });

  test("rejects a calendar date that never occurs", () => {
    expect(() =>
      computeNextRunAt(
        { type: "cron", expression: "0 0 30 2 *" },
        new Date("2026-10-17T00:00:00.000Z"),
      ),
    ).toThrow("Unable to compute next run time for cron expression: 0 0 30 2 *");
  });

  test.each(["*", "*/2"])("rejects impossible month lists with weekday %s", (weekday) => {
    const expression = `0 0 31 2,4,6,9,11 ${weekday}`;

    expect(() =>
      computeNextRunAt(
        { type: "cron", expression, timezone: "America/New_York" },
        new Date("2026-10-17T00:00:00.000Z"),
      ),
    ).toThrow(`Unable to compute next run time for cron expression: ${expression}`);
  });

  test("keeps month lists that include a valid selected date", () => {
    const next = computeNextRunAt(
      { type: "cron", expression: "0 0 31 2,4,6,9,11,12 *", timezone: "America/New_York" },
      new Date("2026-10-17T00:00:00.000Z"),
    );

    expect(next.toISOString()).toBe("2026-12-31T05:00:00.000Z");
  });

  test("rejects invalid cron expressions", () => {
    expect(() => validateScheduleCadence({ type: "cron", expression: "not-a-valid-cron" })).toThrow(
      "Cron expressions must have 5 fields",
    );
  });

  test("rejects step fields with extra slash tokens", () => {
    expect(() => validateScheduleCadence({ type: "cron", expression: "*/5/2 * * * *" })).toThrow(
      "Invalid cron minute step",
    );
  });

  test("rejects invalid cron time zones", () => {
    expect(() =>
      validateScheduleCadence({
        type: "cron",
        expression: "0 9 * * *",
        timezone: "Not/AZone",
      }),
    ).toThrow("Invalid cron time zone: Not/AZone");
  });

  test.each(["", "Not/AZone", "UTC+99", "America/Nonexistent"])(
    "consistently rejects invalid time zone %j in validation and computation",
    (timezone) => {
      const cadence = { type: "cron", expression: "0 9 * * *", timezone } as const;
      const expectedError = `Invalid cron time zone: ${timezone}`;

      expect(() => validateScheduleCadence(cadence)).toThrow(expectedError);
      expect(() => computeNextRunAt(cadence, new Date("2026-01-01T00:00:00.000Z"))).toThrow(
        expectedError,
      );
      // Repeat to ensure invalid time zones are never cached as valid.
      expect(() => validateScheduleCadence(cadence)).toThrow(expectedError);
      expect(() => computeNextRunAt(cadence, new Date("2026-01-01T00:00:00.000Z"))).toThrow(
        expectedError,
      );
    },
  );

  test("handles dense UTC schedules across midnight and leap-year boundaries", () => {
    const cadence = { type: "cron", expression: "* * * * *" } as const;
    const utcExplicit = { type: "cron", expression: "* * * * *", timezone: "UTC" } as const;

    const afterMidnightEdge = new Date("2028-02-28T23:59:30.000Z");
    expect(computeNextRunAt(cadence, afterMidnightEdge).toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );
    expect(computeNextRunAt(utcExplicit, afterMidnightEdge).toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );

    const exactMinute = new Date("2026-06-15T12:00:00.000Z");
    expect(computeNextRunAt(cadence, exactMinute).toISOString()).toBe("2026-06-15T12:01:00.000Z");
    expect(computeNextRunAt(cadence, new Date("2026-06-15T11:59:59.999Z")).toISOString()).toBe(
      "2026-06-15T12:00:00.000Z",
    );
  });

  test.each([
    ["Asia/Kolkata", "30 9 * * *", "2026-01-15T03:59:00.000Z", "2026-01-15T04:00:00.000Z"],
    ["Asia/Kathmandu", "45 9 * * *", "2026-01-15T03:59:00.000Z", "2026-01-15T04:00:00.000Z"],
    ["Pacific/Chatham", "45 0 * * *", "2026-07-15T11:59:00.000Z", "2026-07-15T12:00:00.000Z"],
    ["America/St_Johns", "30 9 * * *", "2026-01-15T12:59:00.000Z", "2026-01-15T13:00:00.000Z"],
    ["Pacific/Pago_Pago", "0 0 * * *", "2026-01-15T10:59:00.000Z", "2026-01-15T11:00:00.000Z"],
  ])(
    "computes wall-clock matches for fractional and extreme IANA offset %s",
    (timezone, expression, after, expected) => {
      const next = computeNextRunAt({ type: "cron", expression, timezone }, new Date(after));
      expect(next.toISOString()).toBe(expected);
    },
  );

  test("handles DST spring-forward transitions in northern and southern hemispheres", () => {
    // America/New_York springs forward 2026-03-08 02:00 EST -> 03:00 EDT (07:00Z).
    const nyDaily = computeNextRunAt(
      { type: "cron", expression: "30 2 * * *", timezone: "America/New_York" },
      new Date("2026-03-08T06:00:00.000Z"),
    );
    expect(nyDaily.toISOString()).toBe("2026-03-09T06:30:00.000Z");

    const nyQuarterHour = computeNextRunAt(
      { type: "cron", expression: "*/15 * * * *", timezone: "America/New_York" },
      new Date("2026-03-08T06:45:00.000Z"),
    );
    expect(nyQuarterHour.toISOString()).toBe("2026-03-08T07:00:00.000Z");

    // Australia/Sydney springs forward 2026-10-04 02:00 AEST -> 03:00 AEDT (16:00Z on Oct 3).
    const sydneyDaily = computeNextRunAt(
      { type: "cron", expression: "30 2 * * *", timezone: "Australia/Sydney" },
      new Date("2026-10-03T15:00:00.000Z"),
    );
    expect(sydneyDaily.toISOString()).toBe("2026-10-04T15:30:00.000Z");
  });

  test("handles DST fall-back repeated wall-clock times including GMT transition", () => {
    // Europe/London falls back 2026-10-25 02:00 BST (GMT+1) -> 01:00 GMT (01:00Z).
    const cadence = { type: "cron", expression: "30 1 * * *", timezone: "Europe/London" } as const;
    const first = computeNextRunAt(cadence, new Date("2026-10-25T00:00:00.000Z"));
    const second = computeNextRunAt(cadence, first);

    expect(first.toISOString()).toBe("2026-10-25T00:30:00.000Z");
    expect(second.toISOString()).toBe("2026-10-25T01:30:00.000Z");
  });

  test("handles Feb 29 across non-leap century boundaries in IANA time zones", () => {
    const nyNext = computeNextRunAt(
      { type: "cron", expression: "0 0 29 2 *", timezone: "America/New_York" },
      new Date("2096-02-29T05:00:00.000Z"),
    );
    expect(nyNext.toISOString()).toBe("2104-02-29T05:00:00.000Z");

    const kiritimatiNext = computeNextRunAt(
      { type: "cron", expression: "0 0 29 2 *", timezone: "Pacific/Kiritimati" },
      new Date("2096-02-28T10:00:00.000Z"),
    );
    expect(kiritimatiNext.toISOString()).toBe("2104-02-28T10:00:00.000Z");
  });

  test("matches baseline implementation across randomized expressions, time zones, and timestamps", async () => {
    const { parseCronExpression } = await import("@getpaseo/protocol/schedule/cron-expression");
    const MINUTE_MS = 60_000;
    const DAY_MS = 24 * 60 * MINUTE_MS;
    const GREGORIAN_CYCLE_DAYS = 146_097;

    function baselineCreateOffsetReader(timeZone: string): (time: number) => number {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "longOffset",
      });
      return (time) => {
        const zone = formatter
          .formatToParts(time)
          .find((part) => part.type === "timeZoneName")!.value;
        if (zone === "GMT") {
          return 0;
        }
        const [hours, minutes, seconds = 0] = zone.slice(4).split(":").map(Number);
        const sign = zone[3] === "-" ? -1 : 1;
        return Math.floor(sign * (hours * 60 + minutes + seconds / 60)) * MINUTE_MS;
      };
    }

    function baselineFindOffsetChange(
      start: number,
      end: number,
      offset: number,
      readOffset: (time: number) => number,
    ): number {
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

    const baselineOffsetReaders = new Map<string, (time: number) => number>();
    function baselineGetOffsetReader(
      timezone: string | undefined,
    ): ((time: number) => number) | undefined {
      if (timezone === undefined || timezone === "UTC") {
        return undefined;
      }
      let reader = baselineOffsetReaders.get(timezone);
      if (!reader) {
        reader = baselineCreateOffsetReader(timezone);
        baselineOffsetReaders.set(timezone, reader);
      }
      return reader;
    }

    function baselineGetMatchingMinutes(cron: ReturnType<typeof parseCronExpression>): number[] {
      const matchingMinutes: number[] = [];
      for (let h = 0; h < 24; h += 1) {
        if (!cron.hour.matches(h)) continue;
        for (let m = 0; m < 60; m += 1) {
          if (cron.minute.matches(m)) {
            matchingMinutes.push((h * 60 + m) * MINUTE_MS);
          }
        }
      }
      return matchingMinutes;
    }

    function baselineComputeNextRunAt(
      expression: string,
      timezone: string | undefined,
      after: Date,
    ): Date {
      const cron = parseCronExpression(expression);
      const hasWildcardDay = cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard;
      const matchesUtcDate = (time: number): boolean => {
        const date = new Date(time);
        const dom = cron.dayOfMonth.matches(date.getUTCDate());
        const dow = cron.dayOfWeek.matches(date.getUTCDay());
        return (
          cron.month.matches(date.getUTCMonth() + 1) && (hasWildcardDay ? dom && dow : dom || dow)
        );
      };
      const matchingMinutes = baselineGetMatchingMinutes(cron);
      const firstMinute = (Math.floor(after.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
      const firstDay = Math.floor(firstMinute / DAY_MS) * DAY_MS;
      const limit = firstDay + (GREGORIAN_CYCLE_DAYS + 2) * DAY_MS;
      const readOffset = baselineGetOffsetReader(timezone);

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
        const change =
          readOffset && startOffset !== endOffset
            ? baselineFindOffsetChange(start, end - MINUTE_MS, startOffset, readOffset)
            : end;
        const first = findMatch(start, change, startOffset);
        if (first !== undefined) return new Date(first);
        if (change < end) {
          const second = findMatch(change, end, endOffset);
          if (second !== undefined) return new Date(second);
        }
      }
      throw new Error(`Unable to compute next run time for cron expression: ${expression}`);
    }

    // Seeded Mulberry32 PRNG for deterministic randomized equivalence testing.
    let seed = 0x5eed1234;
    const nextRand = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const expressions = [
      "* * * * *",
      "*/5 * * * *",
      "0,15,30,45 9-17 * * 1-5",
      "30 2 * * *",
      "30 1 * * *",
      "0 0 1,15 * 1,5",
      "59 23 * * 0,6",
      "7 4 */3 1,3,10,11 *",
      "0 0 29 2 *",
      "15 12 31 1,3,5,7,8,10,12 *",
    ];
    const timezones: Array<string | undefined> = [
      undefined,
      "UTC",
      "America/New_York",
      "Europe/London",
      "Asia/Kolkata",
      "Asia/Kathmandu",
      "Australia/Sydney",
      "Pacific/Chatham",
      "Pacific/Kiritimati",
      "Etc/GMT+12",
    ];
    const anchors = [
      Date.UTC(2026, 2, 7, 12, 0, 0), // Near US spring-forward
      Date.UTC(2026, 9, 3, 12, 0, 0), // Near AU spring-forward
      Date.UTC(2026, 9, 24, 18, 0, 0), // Near EU fall-back
      Date.UTC(2026, 10, 1, 0, 0, 0), // Near US fall-back
      Date.UTC(2028, 1, 28, 12, 0, 0), // Near leap day
      Date.UTC(2026, 0, 1, 0, 0, 0),
    ];

    for (let i = 0; i < 200; i += 1) {
      const expression = expressions[Math.floor(nextRand() * expressions.length)]!;
      const timezone = timezones[Math.floor(nextRand() * timezones.length)];
      const anchor = anchors[Math.floor(nextRand() * anchors.length)]!;
      const offsetMs = Math.floor((nextRand() - 0.5) * 4 * DAY_MS);
      const after = new Date(anchor + offsetMs);

      const expected = baselineComputeNextRunAt(expression, timezone, after);
      const actual = computeNextRunAt(
        timezone === undefined
          ? { type: "cron", expression }
          : { type: "cron", expression, timezone },
        after,
      );

      expect(actual.getTime()).toBe(expected.getTime());
    }
  });
});
