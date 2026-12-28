import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { describe, expect, it } from "vitest";
import {
  aggregateSchedules,
  readHostSchedules,
  type HostScheduleList,
} from "./aggregated-schedules";

const SCHEDULE: ScheduleSummary = {
  id: "schedule-1",
  name: "Nightly",
  prompt: "Run the task",
  cadence: { type: "every", everyMs: 60_000 },
  target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp/project" } },
  status: "active",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  nextRunAt: "2026-07-02T01:00:00.000Z",
  lastRunAt: null,
  pausedAt: null,
  expiresAt: null,
  maxRuns: null,
};

function host(
  serverId: string,
  connectionStatus: HostScheduleList["connectionStatus"],
  overrides: Partial<HostScheduleList> = {},
): HostScheduleList {
  return {
    serverId,
    serverName: serverId.toUpperCase(),
    connectionStatus,
    schedules: undefined,
    failed: false,
    ...overrides,
  };
}

const row = (serverId: string) => ({ ...SCHEDULE, serverId, serverName: serverId.toUpperCase() });
const warning = (serverId: string, reason: "connecting" | "request-failed") => ({
  serverId,
  serverName: serverId.toUpperCase(),
  reason,
});

describe("aggregateSchedules", () => {
  it("does not report loaded empty while known hosts are still connecting", () => {
    const list = aggregateSchedules([host("a", "connecting"), host("b", "idle")]);

    expect(list.loadState).toEqual({ status: "connecting" });
  });

  it("is loading while an online host has not answered and there is nothing to show", () => {
    const list = aggregateSchedules([host("a", "online", { schedules: [] }), host("b", "online")]);

    expect(list.loadState).toEqual({ status: "loading" });
  });

  it("is loaded empty once every online host answered with no schedules", () => {
    const list = aggregateSchedules([
      host("a", "online", { schedules: [] }),
      host("b", "online", { schedules: [] }),
    ]);

    expect(list).toEqual({
      loadState: { status: "loaded", data: [] },
      hostWarnings: [],
      isError: false,
    });
  });

  it("names a host that is connecting and has never answered", () => {
    const list = aggregateSchedules([
      host("a", "online", { schedules: [SCHEDULE] }),
      host("b", "connecting"),
    ]);

    expect(list.loadState).toEqual({ status: "loaded", data: [row("a")] });
    expect(list.hostWarnings).toEqual([warning("b", "connecting")]);
  });

  it.each(["connecting", "idle", "offline", "error"] as const)(
    "keeps the last answer of a host that is %s",
    (status) => {
      const list = aggregateSchedules([host("a", status, { schedules: [SCHEDULE] })]);

      expect(list).toEqual({
        loadState: { status: "loaded", data: [row("a")] },
        hostWarnings: [],
        isError: false,
      });
    },
  );

  it("shows no list for a host that is away and never answered", () => {
    expect(aggregateSchedules([host("a", "offline")]).loadState).toEqual({
      status: "loaded",
      data: [],
    });
  });

  it("is an error with nothing to show when the only online host fails", () => {
    const list = aggregateSchedules([
      host("a", "online", { failed: true }),
      host("b", "connecting"),
    ]);

    expect(list.isError).toBe(true);
    expect(list.loadState.status).not.toBe("loaded");
  });

  it("keeps a failed host's last answer and names the host", () => {
    const list = aggregateSchedules([
      host("a", "online", { schedules: [SCHEDULE], failed: true }),
      host("b", "online", { schedules: [] }),
    ]);

    expect(list).toEqual({
      loadState: { status: "loaded", data: [row("a")] },
      hostWarnings: [warning("a", "request-failed")],
      isError: false,
    });
  });
});

describe("readHostSchedules", () => {
  it("fails when the host answers with an error", async () => {
    const client = {
      scheduleList: async () => ({
        requestId: "r",
        schedules: [],
        error: "Schedule storage unavailable",
      }),
    };

    await expect(readHostSchedules(client)).rejects.toThrow("Schedule storage unavailable");
  });
});
