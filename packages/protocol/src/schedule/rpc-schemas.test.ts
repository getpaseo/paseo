import { describe, expect, it } from "vitest";
import {
  ScheduleCreateRequestSchema,
  ScheduleRunIsRunningAgentRequestSchema,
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

  it("bounds schedule and agent ids on running-agent checks", () => {
    const request = {
      type: "schedule.run.is_running_agent.request",
      requestId: "request-1",
      scheduleId: "3f9a1c2b",
      agentId: "a".repeat(128),
    } as const;
    expect(ScheduleRunIsRunningAgentRequestSchema.safeParse(request).success).toBe(true);
    expect(
      ScheduleRunIsRunningAgentRequestSchema.safeParse({ ...request, agentId: "a".repeat(129) })
        .success,
    ).toBe(false);
    expect(
      ScheduleRunIsRunningAgentRequestSchema.safeParse({ ...request, scheduleId: "s".repeat(129) })
        .success,
    ).toBe(false);
  });
});
