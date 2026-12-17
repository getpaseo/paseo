import { describe, expect, test } from "vitest";

import { createScheduleInspectRows } from "./schema.js";
import type { ScheduleRecord, ScheduleRunRecord } from "./types.js";

function buildRun(index: number): ScheduleRunRecord {
  const at = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  return {
    id: `run-${index}`,
    scheduledFor: at,
    startedAt: at,
    endedAt: at,
    status: "succeeded",
    agentId: null,
    output: "ok",
    error: null,
  };
}

function buildSchedule(overrides: Partial<ScheduleRecord>): ScheduleRecord {
  return {
    id: "abcd1234",
    name: null,
    prompt: "check",
    cadence: { type: "every", everyMs: 60_000 },
    target: { type: "new-agent", config: { provider: "claude", cwd: "/tmp" } },
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
    ...overrides,
  };
}

function runCount(schedule: ScheduleRecord): string | undefined {
  return createScheduleInspectRows(schedule).find((row) => row.key === "RunCount")?.value;
}

describe("createScheduleInspectRows", () => {
  test("counts runs pruned from the history", () => {
    const runs = Array.from({ length: 100 }, (_, index) => buildRun(index));
    expect(runCount(buildSchedule({ runs, prunedRunCount: 673 }))).toBe("773");
  });

  test("counts the listed runs when the daemon reports no pruned runs", () => {
    const runs = Array.from({ length: 3 }, (_, index) => buildRun(index));
    expect(runCount(buildSchedule({ runs }))).toBe("3");
  });
});
