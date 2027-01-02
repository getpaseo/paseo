import { describe, expect, it } from "vitest";
import {
  ScheduleCreateRequestSchema,
  ScheduleLogsRequestSchema,
  ScheduleStartRequestSchema,
  ScheduleStartResponseSchema,
  ScheduleUpdateRequestSchema,
} from "./rpc-schemas.js";

describe("schedule RPC schemas", () => {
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

  it("uses dotted names for the start request and response", () => {
    const request = {
      type: "schedule.start.request",
      requestId: "request-1",
      scheduleId: "schedule-1",
    };
    expect(ScheduleStartRequestSchema.parse(request)).toEqual(request);
    expect(
      ScheduleStartRequestSchema.safeParse({ ...request, type: "schedule/start" }).success,
    ).toBe(false);

    const response = {
      type: "schedule.start.response",
      payload: {
        requestId: "request-1",
        scheduleId: "schedule-1",
        runId: "run-1",
        error: null,
      },
    };
    expect(ScheduleStartResponseSchema.parse(response)).toEqual(response);
    expect(
      ScheduleStartResponseSchema.safeParse({ ...response, type: "schedule/start/response" })
        .success,
    ).toBe(false);
  });

  it("accepts an optional run id filter on log requests", () => {
    const filtered = {
      type: "schedule/logs",
      requestId: "request-1",
      scheduleId: "schedule-1",
      runId: "run-1",
    };
    expect(ScheduleLogsRequestSchema.parse(filtered)).toEqual(filtered);
    expect(
      ScheduleLogsRequestSchema.parse({
        type: "schedule/logs",
        requestId: "request-1",
        scheduleId: "schedule-1",
      }),
    ).toEqual({
      type: "schedule/logs",
      requestId: "request-1",
      scheduleId: "schedule-1",
    });
  });
});
