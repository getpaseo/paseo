// @vitest-environment jsdom

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useOpenAgentTabLabels } from "./use-open-agent-tab-labels";

const SERVER_ID = "server-open-labels";
const noClosingTabs = new Set<string>();
const TEST_CLIENT_ID = "cid_test";
const connectedHostRuntimeStore = {
  subscribe: () => () => {},
  getSnapshot: () => ({ serverId: SERVER_ID, connectionStatus: "online" }),
} as unknown as HostRuntimeStore;

function HostRuntimeWrapper({ children }: { children: ReactNode }) {
  return (
    <HostRuntimeStoreProvider store={connectedHostRuntimeStore}>
      {children}
    </HostRuntimeStoreProvider>
  );
}

interface AgentLabelWrite {
  agentId: string;
  labels: Record<string, string> | undefined;
}

function agentTab(agentId: string): WorkspaceTab {
  return {
    tabId: `agent_${agentId}`,
    target: { kind: "agent", agentId },
    createdAt: 1,
  };
}

function seedAgent(agentId: string, overrides: Partial<Agent> = {}): void {
  const agent = {
    id: agentId,
    parentAgentId: "parent",
    labels: {},
    archivedAt: null,
    ...overrides,
  } as Agent;
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, (current) => new Map(current).set(agentId, agent));
}

function createClient(updateAgent: DaemonClient["updateAgent"]) {
  return { updateAgent };
}

beforeEach(() => {
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession(SERVER_ID);
});

describe("useOpenAgentTabLabels", () => {
  it("ignores closing tabs until the close is canceled", async () => {
    const child = agentTab("child");
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const lookup = Promise.withResolvers<string>();
    const getClientId = vi.fn(() => lookup.promise);
    const writes: AgentLabelWrite[] = [];
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (agentId, patch) => {
      writes.push({ agentId, labels: patch.labels });
    });
    const client = createClient(updateAgent);
    seedAgent("parent", { parentAgentId: null });
    seedAgent("child", { parentAgentId: "parent" });
    const { rerender } = renderHook(
      (closingTabIds: Set<string>) =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          tabs: [child],
          closingTabIds,
          enabled: true,
          getClientId,
        }),
      { initialProps: new Set([child.tabId]), wrapper: HostRuntimeWrapper },
    );
    await waitFor(() => expect(getClientId).toHaveBeenCalledTimes(1));
    const lookupSettled = lookup.promise.then(() => undefined);
    lookup.resolve(TEST_CLIENT_ID);
    await act(async () => {
      await lookupSettled;
    });
    expect(updateAgent).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    rerender(noClosingTabs);
    await waitFor(() =>
      expect(writes).toEqual([{ agentId: "child", labels: { [label]: "true" } }]),
    );
  });

  it("does not mark a tab that disappears before its client id resolves and marks it when reopened", async () => {
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const lookup = Promise.withResolvers<string>();
    const getClientId = vi.fn(() => lookup.promise);
    const writes: AgentLabelWrite[] = [];
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (agentId, patch) => {
      writes.push({ agentId, labels: patch.labels });
    });
    const client = createClient(updateAgent);
    seedAgent("parent", { parentAgentId: null });
    seedAgent("child", { parentAgentId: "parent" });
    const { rerender } = renderHook(
      (tabs: WorkspaceTab[]) =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          tabs,
          closingTabIds: noClosingTabs,
          enabled: true,
          getClientId,
        }),
      { initialProps: [agentTab("child")], wrapper: HostRuntimeWrapper },
    );
    await waitFor(() => expect(getClientId).toHaveBeenCalledTimes(1));
    rerender([]);
    const lookupSettled = lookup.promise.then(() => undefined);
    lookup.resolve(TEST_CLIENT_ID);
    await act(async () => {
      await lookupSettled;
    });
    expect(updateAgent).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    rerender([agentTab("child")]);
    await waitFor(() =>
      expect(writes).toEqual([{ agentId: "child", labels: { [label]: "true" } }]),
    );
  });

  it("marks only open child subagent tabs and ignores root agents", async () => {
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const writes: AgentLabelWrite[] = [];
    const getClientId = vi.fn(async () => TEST_CLIENT_ID);
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (agentId, patch) => {
      writes.push({ agentId, labels: patch.labels });
    });
    const client = createClient(updateAgent);
    seedAgent("parent", { parentAgentId: null });
    seedAgent("root", { parentAgentId: null });
    seedAgent("child", { parentAgentId: "parent" });
    renderHook(
      () =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          tabs: [agentTab("root"), agentTab("child")],
          closingTabIds: noClosingTabs,
          enabled: true,
          getClientId,
        }),
      { wrapper: HostRuntimeWrapper },
    );
    await waitFor(() =>
      expect(writes).toEqual([{ agentId: "child", labels: { [label]: "true" } }]),
    );
    expect(updateAgent).toHaveBeenCalledTimes(1);
    expect(updateAgent).not.toHaveBeenCalledWith("root", expect.anything());
  });
});
