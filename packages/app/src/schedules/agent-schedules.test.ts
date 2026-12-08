import { describe, expect, it } from "vitest";
import type { AggregatedSchedule } from "./aggregated-schedules";
import {
  formatScheduleRunTime,
  selectAgentSchedules,
  summarizeAgentSchedules,
} from "./agent-schedules";

const AGENT = "11111111-1111-4111-8111-111111111111";
const OTHER_AGENT = "22222222-2222-4222-8222-222222222222";

function makeSchedule(overrides: Partial<AggregatedSchedule> = {}): AggregatedSchedule {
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

describe("selectAgentSchedules", () => {
  it("keeps only this agent's schedules on this host that can still run", () => {
    const schedules = [
      makeSchedule({ id: "mine" }),
      makeSchedule({ id: "other-agent", target: { type: "agent", agentId: OTHER_AGENT } }),
      makeSchedule({ id: "other-host", serverId: "host-b" }),
      makeSchedule({
        id: "new-agent",
        target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp" } },
      }),
      makeSchedule({ id: "finished", status: "completed" }),
      makeSchedule({ id: "paused", status: "paused", pausedAt: "2026-12-05T00:00:00.000Z" }),
    ];

    expect(
      selectAgentSchedules(schedules, { serverId: "host-a", agentId: AGENT }).map((s) => s.id),
    ).toEqual(["mine", "paused"]);
  });

  it("puts the soonest run first and paused schedules last", () => {
    const schedules = [
      makeSchedule({ id: "paused", status: "paused", nextRunAt: "2026-12-09T01:00:00.000Z" }),
      makeSchedule({ id: "later", nextRunAt: "2026-12-09T16:30:00.000Z" }),
      makeSchedule({ id: "sooner", nextRunAt: "2026-12-09T16:00:00.000Z" }),
    ];

    expect(
      selectAgentSchedules(schedules, { serverId: "host-a", agentId: AGENT }).map((s) => s.id),
    ).toEqual(["sooner", "later", "paused"]);
  });
});

describe("summarizeAgentSchedules", () => {
  it("counts every schedule and reports the soonest active run", () => {
    const selected = selectAgentSchedules(
      [
        makeSchedule({ id: "a", nextRunAt: "2026-12-09T16:30:00.000Z" }),
        makeSchedule({ id: "b", nextRunAt: "2026-12-09T16:00:00.000Z" }),
        makeSchedule({ id: "c", status: "paused" }),
      ],
      { serverId: "host-a", agentId: AGENT },
    );

    expect(summarizeAgentSchedules(selected)).toEqual({
      count: 3,
      nextRunAt: "2026-12-09T16:00:00.000Z",
    });
  });

  it("has no next run when every schedule is paused", () => {
    expect(
      summarizeAgentSchedules([makeSchedule({ status: "paused" }), makeSchedule({ id: "b" })]),
    ).toEqual({ count: 2, nextRunAt: "2026-12-09T16:00:00.000Z" });
    expect(summarizeAgentSchedules([makeSchedule({ status: "paused" })])).toEqual({
      count: 1,
      nextRunAt: null,
    });
  });
});

describe("formatScheduleRunTime", () => {
  const now = new Date(2026, 11, 8, 10, 0);

  it("shows only the time for a run later today", () => {
    expect(formatScheduleRunTime(new Date(2026, 11, 8, 16, 30), now)).not.toMatch(/\d{4}/);
    expect(formatScheduleRunTime(new Date(2026, 11, 8, 16, 30), now)).toMatch(/30/);
  });

  it("adds the weekday within a week and the date after that", () => {
    const tomorrow = formatScheduleRunTime(new Date(2026, 11, 9, 8, 0), now);
    expect(tomorrow).toContain(
      new Date(2026, 11, 9).toLocaleDateString(undefined, { weekday: "short" }),
    );

    const nextMonth = formatScheduleRunTime(new Date(2027, 0, 5, 8, 0), now);
    expect(nextMonth).toContain(
      new Date(2027, 0, 5).toLocaleDateString(undefined, { day: "numeric", month: "short" }),
    );
  });
});
