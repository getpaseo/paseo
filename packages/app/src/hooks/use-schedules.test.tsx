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
    const data =
      loadState.status === "loaded"
        ? loadState.data.filter((schedule) => schedule.serverId === serverId)
        : [];
    expect(selectAgentHeartbeats(data, AGENT_ID)).toHaveLength(1);
  });
});

type ScheduleMutations = ReturnType<typeof useScheduleMutations>;

describe.each([
  ["pausing", "active", "paused", "schedulePause", (m: ScheduleMutations) => m.pauseSchedule],
  ["resuming", "paused", "active", "scheduleResume", (m: ScheduleMutations) => m.resumeSchedule],
  ["deleting", "active", null, "scheduleDelete", (m: ScheduleMutations) => m.deleteSchedule],
] as const)("%s a heartbeat", (name, before, during, request, mutationOf) => {
  it("shows the change at once and takes it back when the host refuses", async () => {
    const serverId = `schedules-${name}`;
    let refuse = () => {};
    let reads = 0;
    const connection = await connectReconnectingHost({
      serverId,
      answers: {
        // Only the first read answers, so nothing but the rollback can restore the list.
        scheduleList: () => {
          reads += 1;
          if (reads > 1) return new Promise(() => {});
          return Promise.resolve({
            requestId: "schedules",
            schedules: [{ ...heartbeat("first"), status: before }],
            error: null,
          });
        },
        [request]: () =>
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
      if (loadState.status !== "loaded") return undefined;
      return loadState.data[0]?.status ?? null;
    };
    await waitFor(() => expect(status()).toBe(before));

    const refused = expect(mutationOf(result.current.mutations)("first")).rejects.toThrow(
      "refused",
    );
    await waitFor(() => expect(status()).toBe(during));
    refuse();
    await refused;

    await waitFor(() => expect(status()).toBe(before));
  });
});
