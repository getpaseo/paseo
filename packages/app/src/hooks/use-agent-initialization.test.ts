import { afterEach, describe, expect, it, vi } from "vitest";
import { useSessionStore } from "@/stores/session-store";
import { TIMELINE_FETCH_PAGE_SIZE } from "@/timeline/timeline-fetch-policy";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import {
  createAgentInitializationTracker,
  createSetAgentInitializing,
  fetchWithAgentInitialization,
  getInitDeferred,
  getInitKey,
  refreshAgentInitializationTimeout,
  rejectInitDeferredsForServer,
  resolveInitDeferred,
} from "@/utils/agent-initialization";
import { ensureAgentIsInitialized, refreshAgent } from "./use-agent-initialization";

const serverId = "server-1";
const agentId = "agent-1";

class FakeDaemonClient {
  readonly refreshedAgentIds: string[] = [];

  async refreshAgent(requestedAgentId: string): Promise<void> {
    this.refreshedAgentIds.push(requestedAgentId);
  }
}

class FakeTimelineRuntime {
  readonly requests: Array<{
    serverId: string;
    agentId: string;
    request: Parameters<HostRuntimeStore["fetchAgentTimeline"]>[2];
  }> = [];

  fetchAgentTimeline: HostRuntimeStore["fetchAgentTimeline"] = async (
    requestedServerId,
    requestedAgentId,
    request,
  ) => {
    this.requests.push({ serverId: requestedServerId, agentId: requestedAgentId, request });
    return undefined as never;
  };
}

function bindSetAgentInitializing() {
  return createSetAgentInitializing(serverId, useSessionStore.getState().setInitializingAgents);
}

afterEach(() => {
  resolveInitDeferred(getInitKey(serverId, agentId));
  useSessionStore.setState({ sessions: {}, agentLastActivity: new Map() });
  vi.restoreAllMocks();
});

describe("ensureAgentIsInitialized", () => {
  it("catches up after loaded authoritative history", () => {
    const client = new FakeDaemonClient();
    const runtime = new FakeTimelineRuntime();
    useSessionStore.getState().initializeSession(serverId, client as never);
    useSessionStore
      .getState()
      .setAgentTimelineCursor(
        serverId,
        new Map([[agentId, { epoch: "epoch-1", startSeq: 1, endSeq: 42 }]]),
      );
    useSessionStore.getState().setAgentAuthoritativeHistoryApplied(serverId, agentId, true);

    void ensureAgentIsInitialized({
      serverId,
      agentId,
      client: client as never,
      runtime,
      setAgentInitializing: bindSetAgentInitializing(),
    });

    expect(runtime.requests).toEqual([
      {
        serverId,
        agentId,
        request: {
          direction: "after",
          cursor: { epoch: "epoch-1", seq: 42 },
          limit: TIMELINE_FETCH_PAGE_SIZE,
          projection: "projected",
          wholeTurns: true,
        },
      },
    ]);
    expect(getInitDeferred(getInitKey(serverId, agentId))?.requestDirection).toBe("after");
  });

  it("requests a bounded projected tail when no authoritative cursor is available", () => {
    const client = new FakeDaemonClient();
    const runtime = new FakeTimelineRuntime();
    useSessionStore.getState().initializeSession(serverId, client as never);

    void ensureAgentIsInitialized({
      serverId,
      agentId,
      client: client as never,
      runtime,
      setAgentInitializing: bindSetAgentInitializing(),
    });

    expect(runtime.requests).toEqual([
      {
        serverId,
        agentId,
        request: {
          direction: "tail",
          limit: TIMELINE_FETCH_PAGE_SIZE,
          projection: "projected",
          wholeTurns: true,
        },
      },
    ]);
    expect(getInitDeferred(getInitKey(serverId, agentId))?.requestDirection).toBe("tail");
  });

  it("requests a bounded projected tail after restoring painted replica items", () => {
    const client = new FakeDaemonClient();
    const runtime = new FakeTimelineRuntime();
    useSessionStore.getState().initializeSession(serverId, null);
    useSessionStore.getState().applyAgentTimelineResponseState(serverId, agentId, {
      items: [
        {
          kind: "assistant_message",
          id: "painted-item",
          text: "Painted before hydration",
          timestamp: new Date("2026-07-27T10:00:00.000Z"),
        },
      ],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: false,
      acknowledgedClientMessageIds: [],
    });

    void ensureAgentIsInitialized({
      serverId,
      agentId,
      client: client as never,
      runtime,
      setAgentInitializing: bindSetAgentInitializing(),
    });

    expect(runtime.requests).toEqual([
      {
        serverId,
        agentId,
        request: {
          direction: "tail",
          limit: TIMELINE_FETCH_PAGE_SIZE,
          projection: "projected",
          wholeTurns: true,
        },
      },
    ]);
  });

  it("catches up after the restored canonical replica range", () => {
    const client = new FakeDaemonClient();
    const runtime = new FakeTimelineRuntime();
    useSessionStore.getState().initializeSession(serverId, null);
    useSessionStore.getState().applyAgentTimelineResponseState(serverId, agentId, {
      items: [
        {
          kind: "assistant_message",
          id: "canonical-item",
          text: "Canonical before restart",
          timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 12 },
          timestamp: new Date("2026-07-27T10:00:00.000Z"),
        },
      ],
      head: [],
      range: { epoch: "epoch-1", startSeq: 10, endSeq: 12 },
      older: "available",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    void ensureAgentIsInitialized({
      serverId,
      agentId,
      client: client as never,
      runtime,
      setAgentInitializing: bindSetAgentInitializing(),
    });

    expect(runtime.requests).toEqual([
      {
        serverId,
        agentId,
        request: {
          direction: "after",
          cursor: { epoch: "epoch-1", seq: 12 },
          limit: TIMELINE_FETCH_PAGE_SIZE,
          projection: "projected",
          wholeTurns: true,
        },
      },
    ]);
    expect(getInitDeferred(getInitKey(serverId, agentId))?.requestDirection).toBe("after");
  });

  it("times out initialization after 65 seconds", async () => {
    vi.useFakeTimers();
    const client = new FakeDaemonClient();
    const runtime = new FakeTimelineRuntime();
    useSessionStore.getState().initializeSession(serverId, client as never);

    const promise = ensureAgentIsInitialized({
      serverId,
      agentId,
      client: client as never,
      runtime,
      setAgentInitializing: bindSetAgentInitializing(),
    });

    vi.advanceTimersByTime(64_999);
    expect(getInitDeferred(getInitKey(serverId, agentId))).toBeDefined();

    vi.advanceTimersByTime(1);

    await expect(promise).rejects.toThrow("History sync timed out after 65s");
    expect(getInitDeferred(getInitKey(serverId, agentId))).toBeUndefined();
    expect(useSessionStore.getState().sessions[serverId]?.initializingAgents.get(agentId)).toBe(
      false,
    );
    vi.useRealTimers();
  });

  it("refreshes the initialization timeout after paged catch-up progress", async () => {
    vi.useFakeTimers();
    const client = new FakeDaemonClient();
    const runtime = new FakeTimelineRuntime();
    useSessionStore.getState().initializeSession(serverId, client as never);
    const setAgentInitializing = bindSetAgentInitializing();
    const key = getInitKey(serverId, agentId);

    const promise = ensureAgentIsInitialized({
      serverId,
      agentId,
      client: client as never,
      runtime,
      setAgentInitializing,
    });

    vi.advanceTimersByTime(64_999);
    refreshAgentInitializationTimeout({ key, agentId, setAgentInitializing });

    vi.advanceTimersByTime(1);
    expect(getInitDeferred(key)).toBeDefined();

    const rejection = expect(promise).rejects.toThrow("History sync timed out after 65s");

    vi.advanceTimersByTime(64_998);
    expect(getInitDeferred(key)).toBeDefined();

    vi.advanceTimersByTime(1);

    await rejection;
    expect(getInitDeferred(key)).toBeUndefined();
    vi.useRealTimers();
  });
});

describe("fetchWithAgentInitialization and server disconnect cleanup", () => {
  it("clears initializing state and init deferred when a fetch resolves as discarded", async () => {
    useSessionStore.getState().initializeSession(serverId, null);
    const setAgentInitializing = bindSetAgentInitializing();
    const key = getInitKey(serverId, agentId);

    const result = await fetchWithAgentInitialization({
      serverId,
      agentId,
      direction: "after",
      setAgentInitializing,
      isDiscarded: (value) => value.outcome === "discarded",
      fetch: async () => {
        expect(getInitDeferred(key)?.requestDirection).toBe("after");
        expect(useSessionStore.getState().sessions[serverId]?.initializingAgents.get(agentId)).toBe(
          true,
        );
        return { outcome: "discarded" as const };
      },
    });

    expect(result).toEqual({ outcome: "discarded" });
    expect(getInitDeferred(key)).toBeUndefined();
    expect(useSessionStore.getState().sessions[serverId]?.initializingAgents.get(agentId)).toBe(
      false,
    );
  });

  it("clears initializing state and init deferred when fetchLatestTail fails after overflow", async () => {
    useSessionStore.getState().initializeSession(serverId, null);
    const setAgentInitializing = bindSetAgentInitializing();
    const key = getInitKey(serverId, agentId);

    await fetchWithAgentInitialization<{ outcome: "overflow" | "discarded" }>({
      serverId,
      agentId,
      direction: "after",
      setAgentInitializing,
      isDiscarded: (value) => value.outcome === "discarded",
      fetch: async () => ({ outcome: "overflow" }),
    });
    expect(getInitDeferred(key)?.requestDirection).toBe("after");

    await expect(
      fetchWithAgentInitialization<{ outcome: "applied" | "discarded" }>({
        serverId,
        agentId,
        direction: "tail",
        setAgentInitializing,
        isDiscarded: (value) => value.outcome === "discarded",
        fetch: async () => {
          throw new Error("tail failed");
        },
      }),
    ).rejects.toThrow("tail failed");

    expect(getInitDeferred(key)).toBeUndefined();
    expect(useSessionStore.getState().sessions[serverId]?.initializingAgents.get(agentId)).toBe(
      false,
    );
  });

  it("rejects init deferreds for a disconnected server without affecting other servers or reconnects", async () => {
    const otherServerId = "server-2";
    const key1 = getInitKey(serverId, agentId);
    const key2 = getInitKey(otherServerId, agentId);
    useSessionStore.getState().initializeSession(serverId, null);
    useSessionStore.getState().initializeSession(otherServerId, null);
    const setAgentInitializing1 = bindSetAgentInitializing();
    const setAgentInitializing2 = createSetAgentInitializing(
      otherServerId,
      useSessionStore.getState().setInitializingAgents,
    );

    let finishStaleFetch!: () => void;
    const staleFetchPromise = fetchWithAgentInitialization({
      serverId,
      agentId,
      direction: "after",
      setAgentInitializing: setAgentInitializing1,
      isDiscarded: (value) => value.outcome === "discarded",
      fetch: () =>
        new Promise<{ outcome: "discarded" }>((resolve) => {
          finishStaleFetch = () => resolve({ outcome: "discarded" });
        }),
    });
    await fetchWithAgentInitialization({
      serverId: otherServerId,
      agentId,
      direction: "after",
      setAgentInitializing: setAgentInitializing2,
      fetch: async () => ({ outcome: "overflow" as const }),
    });

    try {
      expect(getInitDeferred(key1)?.requestDirection).toBe("after");
      expect(getInitDeferred(key2)?.requestDirection).toBe("after");

      rejectInitDeferredsForServer(serverId, new Error("Host disconnected"));

      expect(getInitDeferred(key1)).toBeUndefined();
      expect(getInitDeferred(key2)?.requestDirection).toBe("after");

      // Reconnecting within 65s creates a fresh deferred with the new direction.
      await fetchWithAgentInitialization({
        serverId,
        agentId,
        direction: "tail",
        setAgentInitializing: setAgentInitializing1,
        fetch: async () => ({ outcome: "overflow" as const }),
      });
      const reconnectDeferred = getInitDeferred(key1);
      expect(reconnectDeferred?.requestDirection).toBe("tail");

      // The stale pre-disconnect fetch settling as discarded must not clear the new deferred.
      finishStaleFetch();
      await staleFetchPromise;
      expect(getInitDeferred(key1)).toBe(reconnectDeferred);
    } finally {
      resolveInitDeferred(key1);
      resolveInitDeferred(key2);
      useSessionStore.getState().clearSession(otherServerId);
    }
  });

  it("keeps a superseding catch-up deferred intact when a stale terminal fallback tail settles", async () => {
    useSessionStore.getState().initializeSession(serverId, null);
    const key = getInitKey(serverId, agentId);
    const tracker = createAgentInitializationTracker({
      serverId,
      setAgentInitializing: bindSetAgentInitializing(),
    });

    let finishStaleTail!: () => void;
    const staleTailPromise = tracker.runFetch({
      agentId,
      direction: "tail",
      terminal: true,
      fetch: () =>
        new Promise<void>((resolve) => {
          finishStaleTail = resolve;
        }),
    });

    try {
      const staleDeferred = getInitDeferred(key);
      expect(staleDeferred?.requestDirection).toBe("tail");

      // A newer catch-up supersedes the running one and creates its own deferred.
      tracker.cancel(agentId, "Timeline catch-up superseded", { clearFlag: false });
      let finishReplacement!: () => void;
      const replacementPromise = tracker.runFetch({
        agentId,
        direction: "after",
        fetch: () =>
          new Promise<void>((resolve) => {
            finishReplacement = resolve;
          }),
      });
      const replacementDeferred = getInitDeferred(key);
      expect(replacementDeferred).toBeDefined();
      expect(replacementDeferred).not.toBe(staleDeferred);

      // The superseded terminal tail finishing must not clear the replacement deferred or flag.
      finishStaleTail();
      await staleTailPromise;
      expect(getInitDeferred(key)).toBe(replacementDeferred);
      expect(useSessionStore.getState().sessions[serverId]?.initializingAgents.get(agentId)).toBe(
        true,
      );

      finishReplacement();
      await replacementPromise;
      tracker.settle(agentId);
      expect(getInitDeferred(key)).toBeUndefined();
      expect(useSessionStore.getState().sessions[serverId]?.initializingAgents.get(agentId)).toBe(
        false,
      );
    } finally {
      tracker.dispose("test cleanup");
    }
  });
});

describe("refreshAgent", () => {
  it("fetches a bounded projected tail after refreshing the agent", async () => {
    const client = new FakeDaemonClient();
    const runtime = new FakeTimelineRuntime();
    useSessionStore.getState().initializeSession(serverId, client as never);

    await refreshAgent({
      serverId,
      agentId,
      client: client as never,
      runtime,
      setAgentInitializing: bindSetAgentInitializing(),
    });

    expect(client.refreshedAgentIds).toEqual([agentId]);
    expect(runtime.requests).toEqual([
      {
        serverId,
        agentId,
        request: {
          direction: "tail",
          limit: TIMELINE_FETCH_PAGE_SIZE,
          projection: "projected",
          wholeTurns: true,
        },
      },
    ]);
  });
});
