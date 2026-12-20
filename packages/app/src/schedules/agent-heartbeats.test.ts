import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { formatTimeOfDay, localCalendarDaysBetween } from "@/utils/time";
import type { AggregatedSchedule } from "./aggregated-schedules";
import {
  formatHeartbeatRunTime,
  selectAgentHeartbeats,
  summarizeAgentHeartbeats,
} from "./agent-heartbeats";

const AGENT = "11111111-1111-4111-8111-111111111111";
const OTHER_AGENT = "22222222-2222-4222-8222-222222222222";

function makeHeartbeat(overrides: Partial<AggregatedSchedule> = {}): AggregatedSchedule {
  return {
    id: "schedule-1",
    name: "Daily probe",
    prompt: "Check upstream",
    cadence: { type: "cron", expression: "0 8 * * *" },
    target: { type: "agent", agentId: AGENT },
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    nextRunAt: "2026-12-09T16:00:00.000Z",
    lastRunAt: "2026-12-08T16:00:00.000Z",
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    serverId: "host-a",
    serverName: "Host A",
    ...overrides,
  };
}

function baselineNextRunTime(schedule: AggregatedSchedule): number {
  if (schedule.status !== "active" || !schedule.nextRunAt) return Number.POSITIVE_INFINITY;
  const time = Date.parse(schedule.nextRunAt);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

function baselineSelectAgentHeartbeats(
  schedules: readonly AggregatedSchedule[],
  target: { serverId: string; agentId: string },
): AggregatedSchedule[] {
  return schedules
    .filter(
      (schedule) =>
        schedule.serverId === target.serverId &&
        schedule.target.type === "agent" &&
        schedule.target.agentId === target.agentId &&
        schedule.status !== "completed",
    )
    .sort((left, right) => {
      const leftNext = baselineNextRunTime(left);
      const rightNext = baselineNextRunTime(right);
      if (leftNext !== rightNext) return leftNext - rightNext;
      return left.createdAt.localeCompare(right.createdAt);
    });
}

function baselineFormatHeartbeatRunTime(date: Date, now: Date = new Date()): string {
  const time = formatTimeOfDay(date);
  const daysAhead = localCalendarDaysBetween(now, date);
  if (daysAhead <= 0) return time;
  const locale = i18n.resolvedLanguage;
  if (daysAhead < 7) {
    return `${date.toLocaleDateString(locale, { weekday: "short" })} ${time}`;
  }
  const day = date.toLocaleDateString(locale, { day: "numeric", month: "short" });
  return `${day}, ${time}`;
}

describe("selectAgentHeartbeats", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps only this agent's schedules on this host that can still run", () => {
    const schedules = [
      makeHeartbeat({ id: "mine" }),
      makeHeartbeat({ id: "other-agent", target: { type: "agent", agentId: OTHER_AGENT } }),
      makeHeartbeat({ id: "other-host", serverId: "host-b" }),
      makeHeartbeat({
        id: "new-agent",
        target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp" } },
      }),
      makeHeartbeat({ id: "finished", status: "completed" }),
      makeHeartbeat({ id: "paused", status: "paused", pausedAt: "2026-12-05T00:00:00.000Z" }),
    ];

    expect(
      selectAgentHeartbeats(schedules, { serverId: "host-a", agentId: AGENT }).map((s) => s.id),
    ).toEqual(["mine", "paused"]);
  });

  it("puts the soonest run first and paused schedules last", () => {
    const schedules = [
      makeHeartbeat({ id: "paused", status: "paused", nextRunAt: "2026-12-09T01:00:00.000Z" }),
      makeHeartbeat({ id: "later", nextRunAt: "2026-12-09T16:30:00.000Z" }),
      makeHeartbeat({ id: "sooner", nextRunAt: "2026-12-09T16:00:00.000Z" }),
    ];

    expect(
      selectAgentHeartbeats(schedules, { serverId: "host-a", agentId: AGENT }).map((s) => s.id),
    ).toEqual(["sooner", "later", "paused"]);
  });

  it("handles 0 and 1 matching schedules without invoking Date.parse", () => {
    const parseSpy = vi.spyOn(Date, "parse");
    const target = { serverId: "host-a", agentId: AGENT };

    expect(selectAgentHeartbeats([], target)).toEqual([]);
    expect(
      selectAgentHeartbeats(
        [makeHeartbeat({ id: "only", nextRunAt: "2026-12-09T16:00:00.000Z" })],
        target,
      ).map((s) => s.id),
    ).toEqual(["only"]);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("matches baseline ordering across ties, invalid dates, null nextRunAt, and paused schedules", () => {
    const schedules: AggregatedSchedule[] = [
      makeHeartbeat({
        id: "paused-late-created",
        status: "paused",
        nextRunAt: "2026-12-09T01:00:00.000Z",
        createdAt: "2026-12-05T00:00:00.000Z",
      }),
      makeHeartbeat({
        id: "invalid-date-early",
        nextRunAt: "not-a-valid-date",
        createdAt: "2026-12-01T00:00:00.000Z",
      }),
      makeHeartbeat({
        id: "tie-b",
        nextRunAt: "2026-12-09T16:00:00.000Z",
        createdAt: "2026-12-03T00:00:00.000Z",
      }),
      makeHeartbeat({
        id: "tie-a-1",
        nextRunAt: "2026-12-09T16:00:00.000Z",
        createdAt: "2026-12-02T00:00:00.000Z",
      }),
      makeHeartbeat({
        id: "tie-a-2",
        nextRunAt: "2026-12-09T16:00:00.000Z",
        createdAt: "2026-12-02T00:00:00.000Z",
      }),
      makeHeartbeat({
        id: "null-next",
        nextRunAt: null,
        createdAt: "2026-12-02T12:00:00.000Z",
      }),
      makeHeartbeat({
        id: "empty-next",
        nextRunAt: "",
        createdAt: "2026-12-01T12:00:00.000Z",
      }),
      makeHeartbeat({
        id: "earliest",
        nextRunAt: "2026-12-09T08:00:00.000Z",
        createdAt: "2026-12-09T00:00:00.000Z",
      }),
      makeHeartbeat({
        id: "completed-ignored",
        status: "completed",
        nextRunAt: "2026-12-01T00:00:00.000Z",
      }),
      makeHeartbeat({
        id: "other-agent-ignored",
        target: { type: "agent", agentId: OTHER_AGENT },
      }),
    ];

    const target = { serverId: "host-a", agentId: AGENT };
    const expected = baselineSelectAgentHeartbeats(schedules, target);
    const actual = selectAgentHeartbeats(schedules, target);

    expect(actual).toEqual(expected);
  });

  it("parses each matched active schedule's nextRunAt only once (O(M))", () => {
    const schedules = Array.from({ length: 20 }, (_, i) =>
      makeHeartbeat({
        id: `s-${i}`,
        nextRunAt: new Date(Date.UTC(2026, 11, 9, 20 - i, 0, 0)).toISOString(),
        createdAt: new Date(Date.UTC(2026, 11, 1, i, 0, 0)).toISOString(),
      }),
    );

    const parseSpy = vi.spyOn(Date, "parse");
    const result = selectAgentHeartbeats(schedules, { serverId: "host-a", agentId: AGENT });

    expect(result).toHaveLength(20);
    expect(parseSpy).toHaveBeenCalledTimes(20);
  });
});

describe("summarizeAgentHeartbeats", () => {
  it("counts every heartbeat and reports the soonest active run", () => {
    const selected = selectAgentHeartbeats(
      [
        makeHeartbeat({ id: "a", nextRunAt: "2026-12-09T16:30:00.000Z" }),
        makeHeartbeat({ id: "b", nextRunAt: "2026-12-09T16:00:00.000Z" }),
        makeHeartbeat({ id: "c", status: "paused" }),
      ],
      { serverId: "host-a", agentId: AGENT },
    );

    expect(summarizeAgentHeartbeats(selected)).toEqual({
      count: 3,
      paused: false,
      nextRunAt: "2026-12-09T16:00:00.000Z",
    });
  });

  it("is paused only when every heartbeat is", () => {
    expect(summarizeAgentHeartbeats([makeHeartbeat({ status: "paused" })])).toEqual({
      count: 1,
      paused: true,
      nextRunAt: null,
    });
  });

  it("is not paused while a resumed heartbeat waits for its next run time", () => {
    expect(summarizeAgentHeartbeats([makeHeartbeat({ nextRunAt: null })])).toEqual({
      count: 1,
      paused: false,
      nextRunAt: null,
    });
  });
});

describe("formatHeartbeatRunTime", () => {
  const now = new Date(2026, 11, 8, 10, 0);
  const yesterday = new Date(2026, 11, 7, 15, 0);
  const laterToday = new Date(2026, 11, 8, 16, 30);
  const tomorrow = new Date(2026, 11, 9, 8, 0);
  const sixDaysAhead = new Date(2026, 11, 14, 21, 15);
  const sevenDaysAhead = new Date(2026, 11, 15, 8, 0);
  const nextMonth = new Date(2027, 0, 5, 8, 0);

  afterEach(async () => {
    vi.restoreAllMocks();
    await i18n.changeLanguage("en");
  });

  it("shows only the time for a run later today", () => {
    expect(formatHeartbeatRunTime(laterToday, now)).not.toMatch(/\d{4}/);
    expect(formatHeartbeatRunTime(laterToday, now)).toMatch(/30/);
  });

  it("adds the weekday within a week and the date after that, in the app's language", async () => {
    await i18n.changeLanguage("fr");

    expect(formatHeartbeatRunTime(tomorrow, now)).toContain("mer.");
    expect(formatHeartbeatRunTime(nextMonth, now)).toContain("5 janv.");
  });

  it("matches baseline identically across locales, boundary days, and repeated cached calls", () => {
    const locales: Array<string | undefined> = [
      undefined,
      "en",
      "en-US",
      "en-GB",
      "fr",
      "de",
      "ja",
      "es",
      "zh-CN",
      "pt-BR",
    ];
    const dates = [yesterday, laterToday, tomorrow, sixDaysAhead, sevenDaysAhead, nextMonth];

    const originalResolvedLanguage = i18n.resolvedLanguage;
    try {
      for (const locale of locales) {
        Object.defineProperty(i18n, "resolvedLanguage", {
          value: locale,
          configurable: true,
          writable: true,
        });
        for (const date of dates) {
          const expected = baselineFormatHeartbeatRunTime(date, now);
          // Call twice per (locale, date) to exercise both cache miss and cache hit paths.
          expect(formatHeartbeatRunTime(date, now)).toBe(expected);
          expect(formatHeartbeatRunTime(date, now)).toBe(expected);
        }
      }
    } finally {
      Object.defineProperty(i18n, "resolvedLanguage", {
        value: originalResolvedLanguage,
        configurable: true,
        writable: true,
      });
    }
  });

  it("preserves invalid-date and invalid-locale error semantics", () => {
    const invalidDate = new Date(Number.NaN);
    expect(() => formatHeartbeatRunTime(invalidDate, now)).toThrow(RangeError);
    expect(() => baselineFormatHeartbeatRunTime(invalidDate, now)).toThrow(RangeError);

    // Invalid `now` with valid `date` produces NaN daysAhead and falls through to day + time.
    expect(formatHeartbeatRunTime(tomorrow, invalidDate)).toBe(
      baselineFormatHeartbeatRunTime(tomorrow, invalidDate),
    );

    const originalResolvedLanguage = i18n.resolvedLanguage;
    try {
      for (const invalidLocale of ["", "not_a_valid_locale!!!"]) {
        Object.defineProperty(i18n, "resolvedLanguage", {
          value: invalidLocale,
          configurable: true,
          writable: true,
        });
        expect(() => formatHeartbeatRunTime(tomorrow, now)).toThrow(RangeError);
        expect(() => baselineFormatHeartbeatRunTime(tomorrow, now)).toThrow(RangeError);
        expect(() => formatHeartbeatRunTime(nextMonth, now)).toThrow(RangeError);
        expect(() => baselineFormatHeartbeatRunTime(nextMonth, now)).toThrow(RangeError);
      }
    } finally {
      Object.defineProperty(i18n, "resolvedLanguage", {
        value: originalResolvedLanguage,
        configurable: true,
        writable: true,
      });
    }
  });

  it("remains exact when cycling past the bounded formatter cache size", () => {
    const locales = [
      "en-US",
      "en-GB",
      "en-AU",
      "en-CA",
      "en-IE",
      "en-NZ",
      "en-SG",
      "en-IN",
      "fr-FR",
      "fr-CA",
      "fr-BE",
      "fr-CH",
      "de-DE",
      "de-AT",
      "de-CH",
      "es-ES",
      "es-MX",
      "es-AR",
      "es-CO",
      "it-IT",
      "pt-PT",
      "pt-BR",
      "nl-NL",
      "nl-BE",
      "sv-SE",
      "da-DK",
      "nb-NO",
      "fi-FI",
      "pl-PL",
      "cs-CZ",
      "tr-TR",
      "ru-RU",
      "uk-UA",
      "ja-JP",
      "ko-KR",
      "zh-CN",
      "zh-TW",
      "ar-SA",
    ];
    const originalResolvedLanguage = i18n.resolvedLanguage;
    try {
      for (const locale of locales) {
        Object.defineProperty(i18n, "resolvedLanguage", {
          value: locale,
          configurable: true,
          writable: true,
        });
        expect(formatHeartbeatRunTime(tomorrow, now)).toBe(
          baselineFormatHeartbeatRunTime(tomorrow, now),
        );
        expect(formatHeartbeatRunTime(nextMonth, now)).toBe(
          baselineFormatHeartbeatRunTime(nextMonth, now),
        );
      }
      // Re-query evicted first locale to verify clean re-population.
      Object.defineProperty(i18n, "resolvedLanguage", {
        value: locales[0],
        configurable: true,
        writable: true,
      });
      expect(formatHeartbeatRunTime(tomorrow, now)).toBe(
        baselineFormatHeartbeatRunTime(tomorrow, now),
      );
      expect(formatHeartbeatRunTime(nextMonth, now)).toBe(
        baselineFormatHeartbeatRunTime(nextMonth, now),
      );
    } finally {
      Object.defineProperty(i18n, "resolvedLanguage", {
        value: originalResolvedLanguage,
        configurable: true,
        writable: true,
      });
    }
  });
});
