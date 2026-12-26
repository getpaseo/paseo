import { expect, test } from "vitest";
import { createReportTracker, type ReportTracker } from "./report-tracker.js";

function callTool(tracker: ReportTracker, turnId: string | undefined, name: string): void {
  const call = { type: "tool_call" as const, turnId, callId: name, name };
  tracker.onActivity({ ...call, status: "running" });
  tracker.onActivity({ ...call, status: "completed" });
}

test("a turn stays reported until a later outcome is handled, however many turns follow", () => {
  const tracker = createReportTracker({ remote: true });
  tracker.onActivity({ type: "turn_started", turnId: "t0" });
  tracker.markReported();
  for (let turn = 0; turn < 100; turn++) {
    tracker.onActivity({ type: "turn_ended", turnId: `t${turn}` });
  }
  tracker.forgetTurnsBefore("t0");
  expect(tracker.isReported("t0")).toBe(true);
  expect(tracker.isReported("t1")).toBe(false);
  tracker.forgetTurnsBefore("t1");
  expect(tracker.isReported("t0")).toBe(false);
});

test("a report that arrives before the first frame of its turn counts for that turn", () => {
  const tracker = createReportTracker({ remote: true });
  tracker.markReported();
  tracker.onActivity({ type: "turn_ended", turnId: "t1" });
  expect(tracker.isReported("t1")).toBe(true);
  tracker.onActivity({ type: "turn_ended", turnId: "t2" });
  expect(tracker.isReported("t2")).toBe(false);
});

test("a tool that ran alongside the report keeps it, a tool started afterwards does not", () => {
  const tracker = createReportTracker({ remote: false });
  const read = { type: "tool_call" as const, turnId: "t1", callId: "read", name: "Read" };
  tracker.onActivity({ ...read, status: "running" });
  tracker.markReported();
  callTool(tracker, "t1", "paseo_send_agent_prompt");
  tracker.onActivity({ ...read, status: "completed" });
  expect(tracker.isReported("t1")).toBe(true);

  callTool(tracker, "t1", "Bash");
  expect(tracker.isReported("t1")).toBe(false);
});

test("turns without ids are told apart by their start and end", () => {
  const tracker = createReportTracker({ remote: false });
  tracker.onActivity({ type: "turn_started" });
  tracker.markReported();
  tracker.onActivity({ type: "turn_ended" });
  expect(tracker.isReported()).toBe(true);
  tracker.onActivity({ type: "turn_started" });
  expect(tracker.isReported()).toBe(false);
});
