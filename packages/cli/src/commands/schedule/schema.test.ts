import { expect, it } from "vitest";
import { defaultOutputOptions, renderQuiet } from "../../output/index.js";
import { createScheduleInspectRows, createScheduleInspectSchema } from "./schema.js";
import type { ScheduleRecord } from "./types.js";

it("shows a bound workspace and its effective archive setting while preserving quiet output", () => {
  const schedule: ScheduleRecord = {
    id: "abcdef12",
    name: "Review",
    prompt: "Review changes",
    cadence: { type: "every", everyMs: 60000 },
    target: {
      type: "new-agent",
      config: { provider: "claude", cwd: "/", workspaceId: "wks_reports" },
    },
    status: "active",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
  };
  const data = createScheduleInspectRows(schedule);
  expect(data).toContainEqual({ key: "WorkspaceId", value: "wks_reports" });
  expect(data).toContainEqual({ key: "ArchiveOnFinish", value: "false" });
  for (const row of data) {
    row.key = row.key.toUpperCase();
  }
  const schema = createScheduleInspectSchema(schedule);
  expect(renderQuiet({ type: "list", data, schema }, defaultOutputOptions)).toBe(schedule.id);
});
