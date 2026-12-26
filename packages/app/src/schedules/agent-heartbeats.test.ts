import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  formatHeartbeatRunTime,
  isPastHeartbeatRunTime,
  nextHeartbeatExpiryDelayMs,
  selectAgentHeartbeats,
  summarizeAgentHeartbeats,
  visibleHeartbeatNextRunAt,
} from "./agent-heartbeats";

const AGENT = "11111111-1111-4111-8111-111111111111";
const OTHER_AGENT = "22222222-2222-4222-8222-222222222222";

function makeHeartbeat(overrides: Partial<ScheduleSummary> = {}): ScheduleSummary {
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
    ...overrides,
  };
}

describe("selectAgentHeartbeats", () => {
  it("keeps only this agent's schedules on the host that can still run", () => {
    const schedules = [
      makeHeartbeat({ id: "mine" }),
      makeHeartbeat({ id: "other-agent", target: { type: "agent", agentId: OTHER_AGENT } }),
      makeHeartbeat({
        id: "new-agent",
        target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp" } },
      }),
      makeHeartbeat({ id: "finished", status: "completed" }),
      makeHeartbeat({ id: "paused", status: "paused", pausedAt: "2026-12-05T00:00:00.000Z" }),
    ];

    expect(selectAgentHeartbeats(schedules, AGENT).map((s) => s.id)).toEqual(["mine", "paused"]);
  });

  it("puts the soonest run first and paused schedules last", () => {
    const schedules = [
      makeHeartbeat({ id: "paused", status: "paused", nextRunAt: "2026-12-09T01:00:00.000Z" }),
      makeHeartbeat({ id: "later", nextRunAt: "2026-12-09T16:30:00.000Z" }),
      makeHeartbeat({ id: "sooner", nextRunAt: "2026-12-09T16:00:00.000Z" }),
    ];

    expect(selectAgentHeartbeats(schedules, AGENT).map((s) => s.id)).toEqual([
      "sooner",
      "later",
      "paused",
    ]);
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
      AGENT,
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

  it("hides past next-run timestamps when stale/offline so yesterday's time does not display", () => {
    const now = new Date("2026-12-09T10:00:00.000Z");
    const yesterday = "2026-12-08T08:00:00.000Z";
    const laterToday = "2026-12-09T18:00:00.000Z";

    expect(isPastHeartbeatRunTime(yesterday, now)).toBe(true);
    expect(isPastHeartbeatRunTime(laterToday, now)).toBe(false);
    expect(visibleHeartbeatNextRunAt(yesterday, { hidePast: true, now })).toBeNull();
    expect(visibleHeartbeatNextRunAt(yesterday, { hidePast: false, now })).toBe(yesterday);
    expect(visibleHeartbeatNextRunAt(laterToday, { hidePast: true, now })).toBe(laterToday);

    // All past while offline -> hides nextRunAt without hiding the pill count.
    expect(
      summarizeAgentHeartbeats([makeHeartbeat({ nextRunAt: yesterday })], {
        hidePastNextRun: true,
        now,
      }),
    ).toEqual({
      count: 1,
      paused: false,
      nextRunAt: null,
    });

    // Past + future while offline -> skips past and shows the soonest future run.
    const selected = selectAgentHeartbeats(
      [
        makeHeartbeat({ id: "past", nextRunAt: yesterday }),
        makeHeartbeat({ id: "future", nextRunAt: laterToday }),
      ],
      AGENT,
    );
    expect(summarizeAgentHeartbeats(selected, { hidePastNextRun: true, now })).toEqual({
      count: 2,
      paused: false,
      nextRunAt: laterToday,
    });
  });

  it("computes the delay until the soonest future run expires", () => {
    const now = new Date("2026-12-09T09:59:00.000Z");
    const heartbeats = [
      makeHeartbeat({ id: "past", nextRunAt: "2026-12-09T09:00:00.000Z" }),
      makeHeartbeat({ id: "paused", status: "paused", nextRunAt: "2026-12-09T09:59:10.000Z" }),
      makeHeartbeat({ id: "later", nextRunAt: "2026-12-09T10:05:00.000Z" }),
      makeHeartbeat({ id: "soon", nextRunAt: "2026-12-09T10:00:00.000Z" }),
    ];
    expect(nextHeartbeatExpiryDelayMs(heartbeats, now)).toBe(60_001);
    expect(nextHeartbeatExpiryDelayMs([heartbeats[0]!, heartbeats[1]!], now)).toBeNull();
  });
});

describe("formatHeartbeatRunTime", () => {
  const now = new Date(2026, 11, 8, 10, 0);
  const tomorrow = new Date(2026, 11, 9, 8, 0);
  const nextMonth = new Date(2027, 0, 5, 8, 0);

  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("shows only the time for a run later today", () => {
    expect(formatHeartbeatRunTime(new Date(2026, 11, 8, 16, 30), now)).not.toMatch(/\d{4}/);
    expect(formatHeartbeatRunTime(new Date(2026, 11, 8, 16, 30), now)).toMatch(/30/);
  });

  it("adds the weekday within a week and the date after that, in the app's language", async () => {
    await i18n.changeLanguage("fr");

    expect(formatHeartbeatRunTime(tomorrow, now)).toContain("mer.");
    expect(formatHeartbeatRunTime(nextMonth, now)).toContain("5 janv.");
  });
});
