/**
 * @vitest-environment jsdom
 */
import { act, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { queryClient } from "@/data/query-client";
import { invalidateServerDataQueriesAfterReconnect } from "@/data/push-router";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { prefetchDaemonConfig, useDaemonConfig } from "./use-daemon-config";

const CONFIG: MutableDaemonConfig = {
  providers: {},
  agentProfiles: [
    {
      id: "handyman",
      name: "Handyman",
      provider: "hermes-gateway",
      model: "opencode-go:deepseek-v4.1-flash",
    },
  ],
} as MutableDaemonConfig;

afterEach(() => {
  queryClient.clear();
});

async function connectHost(serverId: string) {
  const getDaemonConfig = vi.fn(async (_requestId?: string) => ({
    requestId: "test-request",
    config: CONFIG,
  }));
  const connection = await connectReconnectingHost({
    serverId,
    answers: { getDaemonConfig },
  });
  return { connection, getDaemonConfig };
}

describe("useDaemonConfig mount freshness", () => {
  it("fetches on mount while online", async () => {
    const { connection, getDaemonConfig } = await connectHost("fresh-online");
    const view = connection.render(() => useDaemonConfig("fresh-online"));
    await waitFor(() => expect(view.result.current.config).not.toBeNull());
    expect(view.result.current.config?.agentProfiles).toHaveLength(1);
    expect(getDaemonConfig).toHaveBeenCalledTimes(1);
  });

  it("fetches when a mount made offline comes back online", async () => {
    const { connection, getDaemonConfig } = await connectHost("fresh-offline");
    await connection.disconnect();
    const view = connection.render(() => useDaemonConfig("fresh-offline"));
    expect(view.result.current.config).toBeNull();
    expect(getDaemonConfig).not.toHaveBeenCalled();

    await connection.reconnect();
    await waitFor(() => expect(view.result.current.config).not.toBeNull());
    expect(getDaemonConfig).toHaveBeenCalledTimes(1);
  });

  it("refetches an unmounted, invalidated entry on remount", async () => {
    const { connection, getDaemonConfig } = await connectHost("fresh-remount");
    const first = connection.render(() => useDaemonConfig("fresh-remount"));
    await waitFor(() => expect(first.result.current.config).not.toBeNull());
    act(() => first.unmount());

    act(() => {
      invalidateServerDataQueriesAfterReconnect({ queryClient, serverId: "fresh-remount" });
    });
    expect(getDaemonConfig).toHaveBeenCalledTimes(1);

    const second = connection.render(() => useDaemonConfig("fresh-remount"));
    await waitFor(() => expect(second.result.current.config).not.toBeNull());
    expect(getDaemonConfig).toHaveBeenCalledTimes(2);
  });
});

describe("prefetchDaemonConfig", () => {
  it("fills the daemon-config cache so a later hook mount reads it without fetching", async () => {
    const { connection, getDaemonConfig } = await connectHost("prefetched");
    const client = connection.client as DaemonClient;

    act(() => prefetchDaemonConfig("prefetched", client));
    await waitFor(() =>
      expect(queryClient.getQueryData(daemonConfigQueryKey("prefetched"))).toEqual(CONFIG),
    );
    expect(getDaemonConfig).toHaveBeenCalledTimes(1);

    const view = connection.render(() => useDaemonConfig("prefetched"));
    expect(view.result.current.config).toEqual(CONFIG);
    // Still one call: the mount reads the prefetched entry instead of fetching again.
    expect(getDaemonConfig).toHaveBeenCalledTimes(1);
  });

  it("does not refetch an entry that is still fresh", async () => {
    const { connection, getDaemonConfig } = await connectHost("prefetched-fresh");
    const client = connection.client as DaemonClient;

    act(() => prefetchDaemonConfig("prefetched-fresh", client));
    await waitFor(() =>
      expect(queryClient.getQueryData(daemonConfigQueryKey("prefetched-fresh"))).toEqual(CONFIG),
    );
    act(() => prefetchDaemonConfig("prefetched-fresh", client));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getDaemonConfig).toHaveBeenCalledTimes(1);
  });
});
