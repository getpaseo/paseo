// @vitest-environment jsdom

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { getOrCreateClientId } from "@/utils/client-id";
import { useOpenAgentTabLabels } from "./use-open-agent-tab-labels";

const SERVER_ID = "server-open-labels";
const noClosingTabs = new Set<string>();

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
  useSessionStore.getState().clearSession(SERVER_ID);
});

describe("useOpenAgentTabLabels", () => {
  it("ignores closing tabs until the close is canceled", async () => {
    const child = agentTab("child");
    const writes: string[] = [];
    const client = createClient(async (id) => {
      writes.push(id);
    });
    seedAgent("child");
    const { rerender } = renderHook(
      (closingTabIds: Set<string>) =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          tabs: [child],
          closingTabIds,
          enabled: true,
        }),
      { initialProps: new Set([child.tabId]) },
    );
    await act(async () => {
      await getOrCreateClientId();
    });
    expect(writes).toEqual([]);
    rerender(noClosingTabs);
    await waitFor(() => expect(writes).toEqual(["child"]));
  });

  it("drops a pending open when the tab disappears and marks it again on reopen", async () => {
    const writes: string[] = [];
    const client = createClient(async (id) => {
      writes.push(id);
    });
    seedAgent("child");
    const { rerender } = renderHook(
      (tabs: WorkspaceTab[]) =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          tabs,
          closingTabIds: noClosingTabs,
          enabled: true,
        }),
      { initialProps: [agentTab("child")] },
    );
    rerender([]);
    await act(async () => {
      await getOrCreateClientId();
    });
    expect(writes).toEqual([]);
    rerender([agentTab("child")]);
    await waitFor(() => expect(writes).toEqual(["child"]));
  });

  it("skips a second tab closed while the first update is pending", async () => {
    const first = Promise.withResolvers<void>();
    const writes: string[] = [];
    const client = createClient(async (id) => {
      writes.push(id);
      if (id === "first") await first.promise;
    });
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
        }),
      { initialProps: [agentTab("first"), agentTab("second")] },
    );
    await waitFor(() => expect(writes).toEqual(["first"]));
    rerender([agentTab("first")]);
    await act(async () => {
      await getOrCreateClientId();
    });
    await act(async () => {
      first.resolve();
    });
    expect(writes).toEqual(["first"]);
  });

  it("retries an open child's label after a failure and skips root agents", async () => {
    const label = getOpenAgentTabLabel(await getOrCreateClientId());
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
