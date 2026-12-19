import { beforeEach, describe, expect, it, vi } from "vitest";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

import { runRunOnceCommand } from "./run-once.js";

const mocks = vi.hoisted(() => ({
  scheduleStart: vi.fn(),
  scheduleLogs: vi.fn(),
  scheduleInspect: vi.fn(),
  scheduleRunOnce: vi.fn(),
  close: vi.fn(),
  supportsStart: true,
}));

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    scheduleInspect: mocks.scheduleInspect,
    scheduleStartSupported: () => mocks.supportsStart,
    scheduleStart: mocks.scheduleStart,
    scheduleLogs: mocks.scheduleLogs,
    scheduleRunOnce: mocks.scheduleRunOnce,
    close: mocks.close,
  })),
  getDaemonHost: vi.fn(() => "ws://127.0.0.1:6767"),
}));

const scheduleRecord = {
  id: "schedule-1",
  name: "nightly",
  prompt: "Say done.",
  cadence: { type: "every" as const, everyMs: 60_000 },
  target: { type: "new-agent" as const, config: { provider: "codex", cwd: "/tmp/project" } },
  status: "active" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  nextRunAt: "2026-01-01T00:01:00.000Z",
  lastRunAt: null,
  pausedAt: null,
  expiresAt: null,
  maxRuns: null,
  runs: [],
};

function runRecord(status: "running" | "succeeded") {
  return {
    id: "run-1",
    scheduledFor: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: status === "running" ? null : "2026-01-01T00:00:03.000Z",
    status,
    agentId: status === "running" ? null : "agent-1",
    output: status === "running" ? null : "done",
    error: null,
  };
}

describe("runRunOnceCommand", () => {
  beforeEach(() => {
    mocks.supportsStart = true;
    mocks.scheduleStart.mockReset().mockResolvedValue({
      requestId: "request-1",
      scheduleId: "schedule-1",
      runId: "run-1",
      error: null,
    });
    mocks.scheduleLogs.mockReset();
    mocks.scheduleInspect
      .mockReset()
      .mockResolvedValue({ requestId: "request-1", schedule: scheduleRecord, error: null });
    mocks.scheduleRunOnce.mockReset().mockResolvedValue({
      requestId: "request-1",
      schedule: scheduleRecord,
      error: null,
    });
    mocks.close.mockReset().mockResolvedValue(undefined);
  });

  it("starts the run, follows its recorded run id, and returns the schedule row", async () => {
    mocks.scheduleLogs
      .mockResolvedValueOnce({ requestId: "request-1", runs: [runRecord("running")], error: null })
      .mockResolvedValueOnce({
        requestId: "request-1",
        runs: [runRecord("succeeded")],
        error: null,
      });

    const result = await runRunOnceCommand("schedule-1", { daemonTarget }, {} as never);

    expect(mocks.scheduleStart).toHaveBeenCalledWith({ id: "schedule-1" });
    expect(mocks.scheduleLogs).toHaveBeenCalledTimes(2);
    expect(mocks.scheduleLogs).toHaveBeenNthCalledWith(1, { id: "schedule-1", runId: "run-1" });
    expect(mocks.scheduleLogs).toHaveBeenNthCalledWith(2, { id: "schedule-1", runId: "run-1" });
    expect(mocks.scheduleRunOnce).not.toHaveBeenCalled();
    expect(result.data.id).toBe("schedule-1");
  });

  it("falls back to run-once on a daemon without the start feature", async () => {
    mocks.supportsStart = false;

    const result = await runRunOnceCommand("schedule-1", { daemonTarget }, {} as never);

    expect(mocks.scheduleRunOnce).toHaveBeenCalledWith({ id: "schedule-1" });
    expect(mocks.scheduleStart).not.toHaveBeenCalled();
    expect(mocks.scheduleLogs).not.toHaveBeenCalled();
    expect(result.data.id).toBe("schedule-1");
  });
});
