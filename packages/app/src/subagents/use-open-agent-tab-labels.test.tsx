// @vitest-environment jsdom

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useOpenAgentTabLabels } from "./use-open-agent-tab-labels";

const SERVER_ID = "server-open-labels";
const noClosingTabs = new Set<string>();
const TEST_CLIENT_ID = "cid_test";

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
    const writes: string[] = [];
    const getClientId = vi.fn(async () => TEST_CLIENT_ID);
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (id) => {
      writes.push(id);
    });
    const client = createClient(updateAgent);
    seedAgent("child");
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
      { initialProps: new Set([child.tabId]) },
    );
    expect(getClientId).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    rerender(noClosingTabs);
    await waitFor(() => expect(writes).toEqual(["child"]));
  });

  it("drops a pending open when the tab disappears and marks it again on reopen", async () => {
    const lookup = Promise.withResolvers<string>();
    const getClientId = vi.fn(() => lookup.promise);
    const writes: string[] = [];
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (id) => {
      writes.push(id);
    });
    const client = createClient(updateAgent);
    seedAgent("child");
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
      { initialProps: [agentTab("child")] },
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
    await waitFor(() => expect(writes).toEqual(["child"]));
  });

  it("skips a second tab closed while the first update is pending", async () => {
    const first = Promise.withResolvers<void>();
    const writes: string[] = [];
    const getClientId = vi.fn(async () => TEST_CLIENT_ID);
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (id) => {
      writes.push(id);
      if (id === "first") await first.promise;
    });
    const client = createClient(updateAgent);
    seedAgent("first");
    seedAgent("second");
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
      { initialProps: [agentTab("first"), agentTab("second")] },
    );
    await waitFor(() => expect(writes).toEqual(["first"]));
    rerender([agentTab("first")]);
    const updateSettled = first.promise.then(() => undefined);
    await act(async () => {
      first.resolve();
      await updateSettled;
    });
    expect(updateAgent).toHaveBeenCalledTimes(1);
    expect(writes).toEqual(["first"]);
  });

  it("retries an open child's label after a failure and skips root agents", async () => {
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const getClientId = vi.fn(async () => TEST_CLIENT_ID);
    const writes: string[] = [];
    const client = createClient(async (id, updates) => {
      if (!writes.length) {
        writes.push("offline");
        throw new Error("offline");
      }
      writes.push(id + "=" + updates.labels?.[label]);
    });
    seedAgent("root", { parentAgentId: null });
    seedAgent("child");
    vi.useFakeTimers();
    try {
      renderHook(() =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          tabs: [agentTab("root"), agentTab("child")],
          closingTabIds: noClosingTabs,
          enabled: true,
          getClientId,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(writes).toEqual(["offline"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(writes).toEqual(["offline", "child=true"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
