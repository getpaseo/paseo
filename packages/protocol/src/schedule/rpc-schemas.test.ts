import { describe, expect, it } from "vitest";
import { ScheduleCreateRequestSchema, ScheduleUpdateRequestSchema } from "./rpc-schemas.js";
import { ScheduleRunSchema, ScheduleTargetSchema } from "./types.js";

describe("schedule RPC schemas", () => {
  it("accepts a create with only a workspace ID for the location", () => {
    const request = {
      type: "schedule/create",
      requestId: "request-1",
      prompt: "Run the task",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "new-agent", config: { provider: "claude", workspaceId: "wks_reports" } },
    };
    expect(ScheduleCreateRequestSchema.parse(request)).toEqual(request);
    expect(ScheduleTargetSchema.safeParse(request.target).success).toBe(false);
  });

  it.each([{}, { workspaceId: "wks_reports" }, { workspaceId: null, cwd: "/repo" }])(
    "preserves workspace update %j",
    (newAgentConfig) => {
      const request = {
        type: "schedule/update",
        requestId: "request-1",
        scheduleId: "schedule-1",
        newAgentConfig,
      };
      expect(ScheduleUpdateRequestSchema.parse(request)).toEqual(request);
    },
  );

  it("reads older runs and keeps a borrowed workspace invisible to the previous run schema", () => {
    const oldRun = {
      id: "run-1",
      scheduledFor: "2026-12-31T09:00:00.000Z",
      startedAt: "2026-12-31T09:00:00.000Z",
      endedAt: null,
      status: "running",
      agentId: null,
      output: null,
      error: null,
    };
    expect(ScheduleRunSchema.parse({ ...oldRun, workspaceId: "wks_owned" })).toEqual({
      ...oldRun,
      workspaceId: "wks_owned",
    });
    const borrowed = ScheduleRunSchema.parse({
      ...oldRun,
      borrowedWorkspaceId: "wks_reports",
      archiveOnFinish: false,
    });
    const previousRunSchema = ScheduleRunSchema.omit({
      borrowedWorkspaceId: true,
      archiveOnFinish: true,
    });
    expect(previousRunSchema.parse(borrowed)).toEqual(oldRun);
  });

  it("round-trips new-agent run options on create requests", () => {
    expect(
      ScheduleCreateRequestSchema.parse({
        type: "schedule/create",
        requestId: "request-1",
        prompt: "Run the task",
        cadence: { type: "every", everyMs: 60_000 },
        target: {
          type: "new-agent",
          config: {
            provider: "claude",
            cwd: "/tmp/project",
            thinkingOptionId: "think-hard",
            archiveOnFinish: false,
            isolation: "worktree",
          },
        },
      }),
    ).toEqual({
      type: "schedule/create",
      requestId: "request-1",
      prompt: "Run the task",
      cadence: { type: "every", everyMs: 60_000 },
      target: {
        type: "new-agent",
        config: {
          provider: "claude",
          cwd: "/tmp/project",
          thinkingOptionId: "think-hard",
          archiveOnFinish: false,
          isolation: "worktree",
        },
      },
    });
  });

  it("round-trips new-agent run options on update requests", () => {
    expect(
      ScheduleUpdateRequestSchema.parse({
        type: "schedule/update",
        requestId: "request-1",
        scheduleId: "schedule-1",
        newAgentConfig: {
          thinkingOptionId: "think-hard",
          archiveOnFinish: false,
          isolation: "worktree",
        },
      }),
    ).toEqual({
      type: "schedule/update",
      requestId: "request-1",
      scheduleId: "schedule-1",
      newAgentConfig: {
        thinkingOptionId: "think-hard",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    });
  });
});
