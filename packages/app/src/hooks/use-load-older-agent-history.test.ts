// @vitest-environment jsdom

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ToastApi, ToastShowOptions } from "@/components/toast-host";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type AgentTimelineCursorState } from "@/stores/session-store";
import { createConnectedHostClient } from "@/test/connected-host";
import { TIMELINE_FETCH_PAGE_SIZE } from "@/timeline/timeline-fetch-policy";
import {
  loadOlderAgentHistory,
  useLoadOlderAgentHistory,
  type LoadOlderAgentHistoryClient,
} from "./use-load-older-agent-history";

const agentId = "agent-1";

interface FakeClient extends LoadOlderAgentHistoryClient {
  calls: Array<{
    agentId: string;
    request: Parameters<LoadOlderAgentHistoryClient["fetchAgentTimeline"]>[1];
  }>;
}

function createClient(behavior: () => Promise<void> = async () => undefined): FakeClient {
  const calls: FakeClient["calls"] = [];
  return {
    calls,
    fetchAgentTimeline: async (id, request) => {
      calls.push({ agentId: id, request });
      await behavior();
    },
  };
}

interface FakeInFlight {
  values: boolean[];
  setInFlight(value: boolean): void;
  get current(): boolean;
}

function createInFlight(initial = false): FakeInFlight {
  const values: boolean[] = [initial];
  return {
    values,
    setInFlight(value) {
      values.push(value);
    },
    get current() {
      return values[values.length - 1] ?? initial;
    },
  };
}

interface FakeToast extends ToastApi {
  shown: Array<{ message: unknown; options: ToastShowOptions | undefined }>;
}

function createToast(): FakeToast {
  const shown: FakeToast["shown"] = [];
  return {
    shown,
    show: (message, options) => {
      shown.push({ message, options });
      return () => {};
    },
    copied: () => {},
    error: () => {},
  };
}

interface FakeLogger {
  warnings: unknown[][];
  warn: (...args: unknown[]) => void;
}

function createLogger(): FakeLogger {
  const warnings: unknown[][] = [];
  return {
    warnings,
    warn: (...args) => {
      warnings.push(args);
    },
  };
}

const someCursor: AgentTimelineCursorState = { epoch: "epoch-1", startSeq: 10, endSeq: 20 };

describe("loadOlderAgentHistory", () => {
  it("no-ops without a cursor", async () => {
    const client = createClient();
    const inFlight = createInFlight();

    const started = await loadOlderAgentHistory(agentId, {
      client,
      cursor: undefined,
      hasOlder: true,
      isLoadingOlder: false,
      setInFlight: inFlight.setInFlight,
    });

    expect(client.calls).toEqual([]);
    expect(inFlight.values).toEqual([false]);
    expect(started).toBe(false);
  });

  it("no-ops when the daemon says no older history exists", async () => {
    const client = createClient();
    const inFlight = createInFlight();

    const started = await loadOlderAgentHistory(agentId, {
      client,
      cursor: someCursor,
      hasOlder: false,
      isLoadingOlder: false,
      setInFlight: inFlight.setInFlight,
    });

    expect(client.calls).toEqual([]);
    expect(inFlight.values).toEqual([false]);
    expect(started).toBe(false);
  });

  it("no-ops when a request is already in flight", async () => {
    const client = createClient();
    const inFlight = createInFlight(true);

    const started = await loadOlderAgentHistory(agentId, {
      client,
      cursor: someCursor,
      hasOlder: true,
      isLoadingOlder: true,
      setInFlight: inFlight.setInFlight,
    });

    expect(client.calls).toEqual([]);
    expect(inFlight.values).toEqual([true]);
    expect(started).toBe(false);
  });

  it("requests the page before the current start cursor and clears in-flight on success", async () => {
    const client = createClient();
    const inFlight = createInFlight();

    const started = await loadOlderAgentHistory(agentId, {
      client,
      cursor: someCursor,
      hasOlder: true,
      isLoadingOlder: false,
      setInFlight: inFlight.setInFlight,
    });

    expect(client.calls).toEqual([
      {
        agentId,
        request: {
          direction: "before",
          cursor: { epoch: "epoch-1", seq: 10 },
          limit: TIMELINE_FETCH_PAGE_SIZE,
          projection: "projected",
          wholeTurns: true,
          timeout: 10_000,
        },
      },
    ]);
    expect(inFlight.values).toEqual([false, true, false]);
    expect(started).toBe(true);
  });

  it("shows a panel toast, warns, and clears in-flight on failure", async () => {
    const error = new Error("network");
    const client = createClient(async () => {
      throw error;
    });
    const inFlight = createInFlight();
    const toast = createToast();
    const logger = createLogger();

    const applied = await loadOlderAgentHistory(agentId, {
      client,
      cursor: someCursor,
      hasOlder: true,
      isLoadingOlder: false,
      setInFlight: inFlight.setInFlight,
      toast,
      logger,
    });

    expect(applied).toBe(false);
    expect(client.calls).toHaveLength(1);
    expect(toast.shown).toEqual([
      {
        message: "Couldn't load older history",
        options: { durationMs: 2200, testID: "agent-load-older-history-toast" },
      },
    ]);
    expect(logger.warnings).toEqual([
      ["[Timeline] failed to load older agent history", agentId, error],
    ]);
    expect(inFlight.values).toEqual([false, true, false]);
  });
});

describe("useLoadOlderAgentHistory", () => {
  it("offers a cached chat's older history, and fetches it only once synced", async () => {
    const serverId = "older-history-host";
    const requests: Parameters<DaemonClient["fetchAgentTimeline"]>[] = [];
    const client = createConnectedHostClient({
      serverId,
      answers: {
        fetchAgentTimeline: async (...request) => {
          requests.push(request);
          throw new Error("request recorded");
        },
      },
    });
    const runtime = getHostRuntimeStore();
    await runtime.upsertDirectConnection({
      serverId,
      endpoint: "localhost:1",
      existingClient: client,
    });
    await waitFor(() => {
      expect(useSessionStore.getState().sessions[serverId]?.hasRestoredCachedDirectory).toBe(true);
    });
    const applyTimeline = (synchronized: boolean) =>
      useSessionStore.getState().applyAgentTimelineResponseState(serverId, agentId, {
        items: [{ kind: "assistant_message", id: "row", text: "row", timestamp: new Date(1) }],
        head: [],
        range: someCursor,
        older: "available",
        newer: false,
        synchronized,
        acknowledgedClientMessageIds: [],
      });
    applyTimeline(false);
    const { result, unmount } = renderHook(() => useLoadOlderAgentHistory({ serverId, agentId }));

    expect(result.current.hasOlder).toBe(true);
    expect(result.current.progressKey).toBeNull();
    await act(() => result.current.loadOlder());
    expect(requests).toEqual([]);

    act(() => applyTimeline(true));
    await act(() => result.current.loadOlder());
    expect(requests).toEqual([
      [
        agentId,
        expect.objectContaining({ direction: "before", cursor: { epoch: "epoch-1", seq: 10 } }),
      ],
    ]);

    unmount();
    await runtime.removeHost(serverId);
  });
});
