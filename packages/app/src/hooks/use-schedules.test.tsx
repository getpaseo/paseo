/**
 * @vitest-environment jsdom
 */
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { selectAgentHeartbeats } from "@/schedules/agent-heartbeats";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useScheduleMutations } from "./use-schedule-mutations";
import { useHostSchedules, useSchedules, type UseSchedulesResult } from "./use-schedules";

const AGENT_ID = "0a1b2c3d-0000-4000-8000-000000000001";

function heartbeat(id: string): ScheduleSummary {
  return {
    id,
    name: null,
    prompt: "Check the build",
    cadence: { type: "every", everyMs: 60_000 },
    target: { type: "agent", agentId: AGENT_ID },
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    nextRunAt: "2026-12-30T00:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
  };
}

/** A host whose schedules the test can change, counting the reads. */
async function connectScheduleHost(serverId: string) {
  const host = { reads: 0, schedules: [heartbeat("first")] };
  const connection = await connectReconnectingHost({
    serverId,
    answers: {
      scheduleList: async () => {
        host.reads += 1;
        return { requestId: "schedules", schedules: host.schedules, error: null };
      },
    },
  });
  return { host, connection };
}

function scheduleIds(result: UseSchedulesResult): string[] | null {
  if (result.loadState.status !== "loaded") return null;
  return result.loadState.data.map((schedule) => schedule.id);
}

describe.each([
  ["the heartbeat pill's host schedules", (serverId: string) => useHostSchedules(serverId)],
  ["the Schedules screen", () => useSchedules()],
] as const)("%s", (name, read) => {
  it("stay on screen while the host is away and are read again when it returns", async () => {
    const serverId = `schedules-${name.length}`;
    const { host, connection } = await connectScheduleHost(serverId);
    const { result, renders } = connection.render(() => read(serverId));
    await waitFor(() => expect(scheduleIds(result.current)).toEqual(["first"]));
    const rendersBeforeDisconnect = renders.length;

    await connection.disconnect();
    expect(scheduleIds(result.current)).toEqual(["first"]);
    expect(result.current.isError).toBe(false);

    host.schedules = [heartbeat("first"), heartbeat("second")];
    await connection.reconnect();
    await waitFor(() => expect(scheduleIds(result.current)).toEqual(["first", "second"]));

    expect(host.reads).toBe(2);
    for (const render of renders.slice(rendersBeforeDisconnect)) {
      expect(scheduleIds(render)).toContain("first");
    }
  });
});

describe("useHostSchedules", () => {
  it("keeps the agent's heartbeats selectable while the host is away", async () => {
    const serverId = "schedules-pill";
    const { connection } = await connectScheduleHost(serverId);
    const { result } = connection.render(() => useHostSchedules(serverId));
    await waitFor(() => expect(scheduleIds(result.current)).toEqual(["first"]));

    await connection.disconnect();

    const { loadState } = result.current;
    const data = loadState.status === "loaded" ? loadState.data : [];
    expect(selectAgentHeartbeats(data, { serverId, agentId: AGENT_ID })).toHaveLength(1);
  });
});

describe("pausing a heartbeat", () => {
  it("shows it paused at once and puts it back when the host refuses", async () => {
    const serverId = "schedules-pause";
    let refuse = () => {};
    const connection = await connectReconnectingHost({
      serverId,
      answers: {
        scheduleList: async () => ({
          requestId: "schedules",
          schedules: [heartbeat("first")],
          error: null,
        }),
        schedulePause: () =>
          new Promise((_resolve, reject) => {
            refuse = () => reject(new Error("refused"));
          }),
      },
    });
    const { result } = connection.render(() => ({
      list: useHostSchedules(serverId),
      mutations: useScheduleMutations({ serverId }),
    }));
    const status = () => {
      const { loadState } = result.current.list;
      return loadState.status === "loaded" ? loadState.data[0]?.status : null;
    };
    await waitFor(() => expect(status()).toBe("active"));

    const paused = result.current.mutations.pauseSchedule("first");
    const refused = expect(paused).rejects.toThrow("refused");
    await waitFor(() => expect(status()).toBe("paused"));
    refuse();
    await refused;
    await waitFor(() => expect(status()).toBe("active"));
  });
});
