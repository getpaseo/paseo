import { describe, expect, it } from "vitest";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { checklistPercentRemaining, groupBoardAgents } from "./board-state";

function agent(id: string, overrides: Partial<AggregatedAgent> = {}): AggregatedAgent {
  return {
    id,
    serverId: "host",
    serverLabel: "Host",
    title: id,
    provider: "codex",
    cwd: "/workspace",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    lastActivityAt: new Date(0),
    createdAt: new Date(0),
    labels: {},
    ...overrides,
  };
}

describe("groupBoardAgents", () => {
  it("uses the open turn and background work to surface activity", () => {
    const turning = agent("turning", {
      turn: { phase: "open", turnId: "turn", startedAt: null, cancellationRequestId: null },
    });
    const background = agent("background", { backgroundWork: { count: 1 } });
    const starting = agent("starting", { status: "initializing" });
    const idle = agent("idle", { requiresAttention: true, attentionReason: "finished" });

    expect(groupBoardAgents([turning, background, starting, idle])).toEqual({
      running: [turning, background, starting],
      needsInput: [],
      failed: [],
      idle: [idle],
    });
  });

  it("prioritizes requested input and keeps an acknowledged error visible", () => {
    const permission = agent("permission", { status: "running", pendingPermissionCount: 1 });
    const reply = agent("reply", { attentionReason: "permission" });
    const failed = agent("failed", { status: "error", requiresAttention: false });

    expect(groupBoardAgents([permission, reply, failed])).toEqual({
      running: [],
      needsInput: [permission, reply],
      failed: [failed],
      idle: [],
    });
  });
});

describe("checklistPercentRemaining", () => {
  it("only measures the items on a known checklist", () => {
    expect(checklistPercentRemaining(undefined)).toBeNull();
    expect(checklistPercentRemaining([])).toBeNull();
    expect(
      checklistPercentRemaining([
        { text: "Read the code", completed: true },
        { text: "Edit the code", completed: false, status: "completed" },
        { text: "Run checks", completed: false, status: "in_progress" },
        { text: "Review", completed: false },
      ]),
    ).toBe(50);
    expect(checklistPercentRemaining([{ text: "Done", completed: true }])).toBe(0);
  });
});
