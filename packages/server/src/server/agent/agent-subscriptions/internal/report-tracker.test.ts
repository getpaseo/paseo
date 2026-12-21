import { describe, expect, test } from "vitest";
import { createReportTracker } from "./report-tracker.js";

describe("createReportTracker", () => {
  test("keys report state by turnId so turn 2 starting never overwrites turn 1 or poisons turn 2", () => {
    const tracker = createReportTracker({ remote: true });

    tracker.onActivity({ type: "turn_started", turnId: "t1" });
    tracker.onActivity({
      type: "tool_call",
      callId: "send-1",
      name: "send_agent_prompt",
      status: "running",
      turnId: "t1",
    });
    tracker.markReported();
    tracker.onActivity({
      type: "tool_call",
      callId: "send-1",
      name: "send_agent_prompt",
      status: "completed",
      turnId: "t1",
    });
    tracker.onActivity({ type: "turn_completed", turnId: "t1" });

    // Turn 2 runs and finishes without reporting while Turn 1's settlement is still unread.
    tracker.onActivity({ type: "turn_started", turnId: "t2" });
    tracker.onActivity({ type: "turn_completed", turnId: "t2" });

    expect(tracker.isReported("t1")).toBe(true);
    expect(tracker.isReported("t2")).toBe(false);
  });

  test("late read for turn 1 never consumes turn 2's report", () => {
    const tracker = createReportTracker({ remote: true });

    tracker.onActivity({ type: "turn_started", turnId: "t1" });
    tracker.onActivity({ type: "turn_completed", turnId: "t1" });

    // Turn 2 starts and reports before Turn 1 is evaluated.
    tracker.onActivity({ type: "turn_started", turnId: "t2" });
    tracker.markReported();
    tracker.onActivity({ type: "turn_completed", turnId: "t2" });

    expect(tracker.isReported("t1")).toBe(false);
    expect(tracker.isReported("t2")).toBe(true);
  });

  test("adopts a remote report arriving before turn_started into that turn without leaking to the next", () => {
    const tracker = createReportTracker({ remote: true });

    tracker.markReported();
    tracker.onActivity({ type: "turn_started", turnId: "t1" });
    tracker.onActivity({
      type: "tool_call",
      callId: "send-1",
      name: "paseo_send_agent_prompt",
      status: "completed",
      turnId: "t1",
    });
    tracker.onActivity({ type: "turn_completed", turnId: "t1" });

    expect(tracker.isReported("t1")).toBe(true);

    tracker.onActivity({ type: "turn_started", turnId: "t2" });
    tracker.onActivity({ type: "turn_completed", turnId: "t2" });
    expect(tracker.isReported("t2")).toBe(false);
  });

  test("attributes a mid-turn report when turn_started was missed and only turn_completed arrives", () => {
    const tracker = createReportTracker({ remote: true });

    tracker.markReported();
    tracker.onActivity({ type: "turn_completed", turnId: "t-mid" });

    expect(tracker.isReported("t-mid")).toBe(true);
    expect(tracker.isReported("t-other")).toBe(false);
  });

  test("preserves report across parallel tools finishing but clears when new work starts after report", () => {
    const tracker = createReportTracker({ remote: false });

    // Parallel Read + send_agent_prompt: Read finishing after markReported does not clear report.
    tracker.onActivity({ type: "turn_started", turnId: "t1" });
    tracker.onActivity({
      type: "tool_call",
      callId: "read-1",
      name: "Read",
      status: "running",
      turnId: "t1",
    });
    tracker.onActivity({
      type: "tool_call",
      callId: "send-1",
      name: "mcp_paseo_send_agent_prompt",
      status: "running",
      turnId: "t1",
    });
    tracker.markReported();
    tracker.onActivity({
      type: "tool_call",
      callId: "send-1",
      name: "mcp_paseo_send_agent_prompt",
      status: "completed",
      turnId: "t1",
    });
    tracker.onActivity({
      type: "tool_call",
      callId: "read-1",
      name: "Read",
      status: "completed",
      turnId: "t1",
    });
    tracker.onActivity({ type: "turn_completed", turnId: "t1" });
    expect(tracker.isReported("t1")).toBe(true);

    // Turn 2 runs Bash after reporting -> workedAfterReport clears report.
    tracker.onActivity({ type: "turn_started", turnId: "t2" });
    tracker.onActivity({
      type: "tool_call",
      callId: "send-2",
      name: "send_agent_prompt",
      status: "running",
      turnId: "t2",
    });
    tracker.markReported();
    tracker.onActivity({
      type: "tool_call",
      callId: "send-2",
      name: "send_agent_prompt",
      status: "completed",
      turnId: "t2",
    });
    tracker.onActivity({
      type: "tool_call",
      callId: "bash-2",
      name: "Bash",
      status: "running",
      turnId: "t2",
    });
    tracker.onActivity({
      type: "tool_call",
      callId: "bash-2",
      name: "Bash",
      status: "completed",
      turnId: "t2",
    });
    tracker.onActivity({ type: "turn_completed", turnId: "t2" });
    expect(tracker.isReported("t2")).toBe(false);
  });

  test("prunes oldest turn entries so long-lived watches do not grow unbounded", () => {
    const tracker = createReportTracker({ remote: true });

    for (let i = 1; i <= 100; i++) {
      const turnId = `t-${i}`;
      tracker.onActivity({ type: "turn_started", turnId });
      tracker.markReported();
      tracker.onActivity({ type: "turn_completed", turnId });
    }

    // Recent turns remain tracked, while oldest turns have been pruned.
    expect(tracker.isReported("t-100")).toBe(true);
    expect(tracker.isReported("t-70")).toBe(true);
    expect(tracker.isReported("t-1")).toBe(false);
  });

  test("supports untagged streams without turnId", () => {
    const tracker = createReportTracker({ remote: false });

    tracker.markReported();
    tracker.onActivity({ type: "turn_completed" });
    expect(tracker.isReported()).toBe(true);

    tracker.onActivity({ type: "turn_started" });
    tracker.onActivity({ type: "turn_completed" });
    expect(tracker.isReported()).toBe(false);
  });
});
