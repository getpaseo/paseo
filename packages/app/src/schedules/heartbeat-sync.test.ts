import { QueryClient } from "@tanstack/react-query";
import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { hostSchedulesQueryKey } from "./aggregated-schedules";
import { mountHeartbeatSync } from "./heartbeat-sync";

const HOST = "host-a";
const AGENT = "11111111-1111-4111-8111-111111111111";
const HOST_LIST = hostSchedulesQueryKey(HOST);
const OTHER_HOST_LIST = hostSchedulesQueryKey("host-b");

function agent(overrides: Partial<Agent> = {}): Agent {
  return { id: AGENT, serverId: HOST, status: "idle", ...overrides } as Agent;
}

function receiveAgent(next: Agent): void {
  useSessionStore.getState().setAgents(HOST, (agents) => new Map(agents).set(next.id, next));
}

function heartbeatFor(agentId: string): ScheduleSummary {
  return { id: "heartbeat-1", target: { type: "agent", agentId } } as ScheduleSummary;
}

describe("mountHeartbeatSync", () => {
  let queryClient: QueryClient;
  let unmount: () => void;

  function cacheScheduleList(schedules: ScheduleSummary[] = []): void {
    queryClient.setQueryData(HOST_LIST, schedules);
    queryClient.setQueryData(OTHER_HOST_LIST, []);
  }

  function isStale(queryKey: readonly string[]): boolean | undefined {
    return queryClient.getQueryState(queryKey)?.isInvalidated;
  }

  beforeEach(() => {
    queryClient = new QueryClient();
    useSessionStore.getState().initializeSession(HOST, null as never);
    receiveAgent(agent());
    unmount = mountHeartbeatSync({ serverId: HOST, queryClient });
  });

  afterEach(() => {
    unmount();
    queryClient.clear();
    useSessionStore.getState().clearSession(HOST);
  });

  it.each<[string, AgentBackgroundWorkSummary | undefined, AgentBackgroundWorkSummary | undefined]>(
    [
      ["the first heartbeat is created", undefined, { count: 1, runningCount: 0 }],
      ["a second is created", { count: 1, runningCount: 0 }, { count: 2, runningCount: 0 }],
      ["the last one is paused or deleted", { count: 1, runningCount: 0 }, undefined],
    ],
  )("refreshes the host's schedules when %s", (_, before, after) => {
    receiveAgent(agent({ backgroundWork: before }));
    cacheScheduleList();

    receiveAgent(agent({ backgroundWork: after }));

    expect(isStale(HOST_LIST)).toBe(true);
    expect(isStale(OTHER_HOST_LIST)).toBe(false);
  });

  it("refreshes when an agent with a heartbeat starts or finishes a turn", () => {
    cacheScheduleList([heartbeatFor(AGENT)]);

    receiveAgent(agent({ status: "running" }));

    expect(isStale(HOST_LIST)).toBe(true);
  });

  it("finds the one agent with a heartbeat among many workspaces", () => {
    const turn = { phase: "idle", cancellationRequestId: null } as const;
    const inWorkspace = (index: number, status: Agent["status"] = "idle") =>
      agent({
        id: `agent-${index}`,
        workspaceId: `ws-${index % 60}`,
        pendingPermissions: [],
        turn,
        status,
      });
    const many = Array.from({ length: 3000 }, (_, index) => inWorkspace(index));
    useSessionStore
      .getState()
      .setAgents(HOST, new Map(many.map((entry) => [entry.id, entry] as const)));
    cacheScheduleList([heartbeatFor("agent-1234")]);

    receiveAgent(inWorkspace(1235, "running"));
    expect(isStale(HOST_LIST)).toBe(false);

    receiveAgent(inWorkspace(1234, "running"));
    expect(isStale(HOST_LIST)).toBe(true);
  });

  it("leaves the list alone for work and turns that cannot change a heartbeat", () => {
    cacheScheduleList([heartbeatFor("someone-else")]);

    receiveAgent(agent({ status: "running" }));
    receiveAgent(agent({ status: "running", backgroundWork: { count: 2 } }));
    receiveAgent(agent({ status: "idle", title: "Renamed" }));

    expect(isStale(HOST_LIST)).toBe(false);
  });
});
