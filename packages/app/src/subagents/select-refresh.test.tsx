/** @vitest-environment jsdom */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore } from "@/stores/session-store";
import { resyncProviderSubagents, useProviderSubagentStore } from "./provider-store";
import { useRefreshProviderSubagents } from "./select";

const switchDeferral = vi.hoisted(() => ({
  active: false,
  pending: new Set<() => void>(),
  useRunAfterWorkspaceSwitch: () => (work: () => void) => {
    if (!switchDeferral.active) {
      work();
      return () => {};
    }
    switchDeferral.pending.add(work);
    return () => {
      switchDeferral.pending.delete(work);
    };
  },
  reveal: () => {
    switchDeferral.active = false;
    const pending = switchDeferral.pending;
    switchDeferral.pending = new Set();
    for (const work of pending) work();
  },
}));

vi.mock("@/mobile-panels/switch-cover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/mobile-panels/switch-cover")>();
  return { ...actual, useRunAfterWorkspaceSwitch: switchDeferral.useRunAfterWorkspaceSwitch };
});

const SERVER_ID = "server-refresh";
const PARENT_ID = "parent-1";
const TRACKED_KEY = `${SERVER_ID}\0${PARENT_ID}\0`;

function fakeDaemon() {
  const requested: string[] = [];
  const client = {
    listProviderSubagents: async (parentAgentId: string) => {
      requested.push(parentAgentId);
      return { requestId: "list", parentAgentId, subagents: [], error: null };
    },
  };
  return { requested, client };
}

function seedSession(client: unknown) {
  useSessionStore.getState().initializeSession(SERVER_ID, client as DaemonClient, 0);
  useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: null,
    version: null,
    features: { providerSubagents: true },
  });
}

function resetTracking() {
  useProviderSubagentStore.setState({
    trackedParents: new Set(),
    trackedParentCounts: new Map(),
  });
}

beforeEach(() => {
  switchDeferral.active = false;
  switchDeferral.pending.clear();
  resetTracking();
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession(SERVER_ID);
  resetTracking();
});

describe("useRefreshProviderSubagents during a workspace switch", () => {
  it("holds tracking and the list until the reveal, so a resync cannot list the chat early", async () => {
    const daemon = fakeDaemon();
    seedSession(daemon.client);
    switchDeferral.active = true;

    const { unmount } = renderHook(() =>
      useRefreshProviderSubagents({ serverId: SERVER_ID, parentAgentId: PARENT_ID }),
    );

    expect(daemon.requested).toEqual([]);
    expect(useProviderSubagentStore.getState().trackedParents.has(TRACKED_KEY)).toBe(false);

    await act(async () => {
      await resyncProviderSubagents(daemon.client as unknown as DaemonClient, SERVER_ID);
    });
    expect(daemon.requested).toEqual([]);

    act(() => switchDeferral.reveal());
    expect(daemon.requested).toEqual([PARENT_ID]);
    expect(useProviderSubagentStore.getState().trackedParentCounts.get(TRACKED_KEY)).toBe(1);

    unmount();
    expect(useProviderSubagentStore.getState().trackedParents.has(TRACKED_KEY)).toBe(false);
  });

  it("releases nothing when the chat unmounts before the deferred refresh runs", () => {
    const daemon = fakeDaemon();
    seedSession(daemon.client);
    switchDeferral.active = true;

    const { unmount } = renderHook(() =>
      useRefreshProviderSubagents({ serverId: SERVER_ID, parentAgentId: PARENT_ID }),
    );
    unmount();

    act(() => switchDeferral.reveal());
    expect(daemon.requested).toEqual([]);
    expect(useProviderSubagentStore.getState().trackedParents.has(TRACKED_KEY)).toBe(false);
    expect(
      useProviderSubagentStore.getState().trackedParentCounts.get(TRACKED_KEY),
    ).toBeUndefined();
  });

  it("tracks and lists at once outside a switch", async () => {
    const daemon = fakeDaemon();
    seedSession(daemon.client);

    const { unmount } = renderHook(() =>
      useRefreshProviderSubagents({ serverId: SERVER_ID, parentAgentId: PARENT_ID }),
    );
    await act(async () => {});
    expect(daemon.requested).toEqual([PARENT_ID]);
    expect(useProviderSubagentStore.getState().trackedParentCounts.get(TRACKED_KEY)).toBe(1);

    unmount();
    expect(useProviderSubagentStore.getState().trackedParents.has(TRACKED_KEY)).toBe(false);
  });
});
