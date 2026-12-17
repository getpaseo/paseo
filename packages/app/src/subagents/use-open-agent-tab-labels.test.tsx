// @vitest-environment jsdom

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useOpenAgentTabLabels } from "./use-open-agent-tab-labels";

const clientIdMock = vi.hoisted(() => ({
  getOrCreateClientId: vi.fn<() => Promise<string>>(),
}));

vi.mock("@/utils/client-id", () => ({
  getOrCreateClientId: clientIdMock.getOrCreateClientId,
}));

const SERVER_ID = "server-open-labels";

function openLabel(clientId: string): string {
  return `paseo.open-agent-tab.${clientId}`;
}

function agentTab(agentId: string): WorkspaceTab {
  return { tabId: `agent_${agentId}`, target: { kind: "agent", agentId }, createdAt: 1 };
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

function createClient(
  updateAgent: (agentId: string, updates: { labels?: Record<string, string> }) => Promise<unknown>,
): DaemonClient {
  return { updateAgent } as unknown as DaemonClient;
}

beforeEach(() => {
  clientIdMock.getOrCreateClientId.mockReset();
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
});

afterEach(() => {
  useSessionStore.getState().clearSession(SERVER_ID);
});

describe("useOpenAgentTabLabels", () => {
  it("does not write the open label when the tab closes while the client ID resolves", async () => {
    const deferred = Promise.withResolvers<string>();
    clientIdMock.getOrCreateClientId.mockResolvedValue("cid_later");
    clientIdMock.getOrCreateClientId.mockReturnValueOnce(deferred.promise);
    const updateAgent = vi.fn(async () => undefined);
    const client = createClient(updateAgent);
    seedAgent("child");

    const { rerender } = renderHook(
      ({ tabs }: { tabs: WorkspaceTab[] }) =>
        useOpenAgentTabLabels({ client, serverId: SERVER_ID, tabs, enabled: true }),
      { initialProps: { tabs: [agentTab("child")] } },
    );

    rerender({ tabs: [] });

    await act(async () => {
      deferred.resolve("cid_discarded");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(updateAgent).not.toHaveBeenCalled();

    rerender({ tabs: [agentTab("child")] });

    await waitFor(() =>
      expect(updateAgent).toHaveBeenCalledWith("child", {
        labels: { [openLabel("cid_later")]: "true" },
      }),
    );
    expect(updateAgent).toHaveBeenCalledTimes(1);
  });

  it("does not mark a second agent when its tab closes while an earlier update is in flight", async () => {
    clientIdMock.getOrCreateClientId.mockResolvedValue("cid_multi");
    const firstUpdate = Promise.withResolvers<unknown>();
    const updateAgent = vi.fn((agentId: string, _updates: { labels?: Record<string, string> }) =>
      agentId === "first" ? firstUpdate.promise : Promise.resolve(undefined),
    );
    const client = createClient(updateAgent);
    seedAgent("first");
    seedAgent("second");

    const { rerender } = renderHook(
      ({ tabs }: { tabs: WorkspaceTab[] }) =>
        useOpenAgentTabLabels({ client, serverId: SERVER_ID, tabs, enabled: true }),
      { initialProps: { tabs: [agentTab("first"), agentTab("second")] } },
    );

    await waitFor(() => expect(updateAgent).toHaveBeenCalledTimes(1));
    expect(updateAgent).toHaveBeenNthCalledWith(1, "first", {
      labels: { [openLabel("cid_multi")]: "true" },
    });

    rerender({ tabs: [agentTab("first")] });

    await act(async () => {
      firstUpdate.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(updateAgent).toHaveBeenCalledTimes(1);
  });

  it("marks parented open tabs and skips root agents", async () => {
    clientIdMock.getOrCreateClientId.mockResolvedValue("cid_normal");
    const updateAgent = vi.fn(async () => undefined);
    const client = createClient(updateAgent);
    seedAgent("child");
    seedAgent("root", { parentAgentId: null });

    renderHook(() =>
      useOpenAgentTabLabels({
        client,
        serverId: SERVER_ID,
        tabs: [agentTab("root"), agentTab("child")],
        enabled: true,
      }),
    );

    await waitFor(() =>
      expect(updateAgent).toHaveBeenCalledWith("child", {
        labels: { [openLabel("cid_normal")]: "true" },
      }),
    );
    expect(updateAgent).toHaveBeenCalledTimes(1);
  });

  it("retries a failed label write after two seconds", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      clientIdMock.getOrCreateClientId.mockResolvedValue("cid_retry");
      const updateAgent = vi
        .fn()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue(undefined);
      const client = createClient(updateAgent);
      seedAgent("child");

      renderHook(() =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          tabs: [agentTab("child")],
          enabled: true,
        }),
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(updateAgent).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(updateAgent).toHaveBeenCalledTimes(2);
      expect(updateAgent).toHaveBeenLastCalledWith("child", {
        labels: { [openLabel("cid_retry")]: "true" },
      });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});
