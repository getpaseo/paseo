/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { queryClient } from "@/data/query-client";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useAgentUsage, useHostReportsUsage, useHostUsage, useUsageHostReports } from "./queries";

type UsageList = Awaited<ReturnType<DaemonClient["listUsageReports"]>>;

const REPORT = {
  id: "report",
  account: {},
  fetchedAt: "2026-12-01T00:00:00.000Z",
  sourceId: "claude",
  sourceLabel: "Claude",
  report: { status: "available" as const, windows: [] },
};

async function connectUsageHost(serverId: string, reports = [REPORT]) {
  const host = { reads: 0 };
  const connection = await connectReconnectingHost({
    serverId,
    features: { usageSources: true },
    answers: {
      listUsageReports: async () => {
        host.reads += 1;
        return { requestId: "usage", reports } as UsageList;
      },
    },
  });
  return { host, connection };
}

describe("useUsageHostReports", () => {
  it("keeps a host's reports while it is away", async () => {
    const { connection } = await connectUsageHost("usage-kept");
    const { result } = connection.render(() => useUsageHostReports({ serverId: "usage-kept" }));
    await waitFor(() => expect(result.current.reports).toHaveLength(1));

    await connection.disconnect();

    expect(result.current.reports).toHaveLength(1);
    expect(result.current.settled).toBe(true);
  });

  it("is settled while no host reports usage", async () => {
    const { host, connection } = await connectUsageHost("usage-none");

    const { result } = connection.render(() => useUsageHostReports({ serverId: null }));

    expect(result.current.settled).toBe(true);
    expect(result.current.reports).toEqual([]);
    expect(host.reads).toBe(0);
  });

  it("is settled for a host that is away and has no reports, without asking it", async () => {
    const { host, connection } = await connectUsageHost("usage-away");
    await connection.disconnect();

    const { result } = connection.render(() => useUsageHostReports({ serverId: "usage-away" }));

    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.reports).toEqual([]);
    expect(host.reads).toBe(0);
  });
});

describe("useHostUsage", () => {
  it("keeps cached usage reports visible across disconnect and reconnect", async () => {
    const { connection } = await connectUsageHost("usage-view-kept");
    const { result } = connection.render(() => useHostUsage("usage-view-kept"));
    await waitFor(() => expect(result.current.view.kind).toBe("ready"));

    await connection.disconnect();
    expect(result.current.view).toMatchObject({ kind: "ready", reports: [REPORT] });

    await connection.reconnect();
    expect(result.current.view).toMatchObject({ kind: "ready", reports: [REPORT] });
  });
});

describe("useAgentUsage", () => {
  it("shows only enabled sources for the same account, including cached reports", async () => {
    const codex = { ...REPORT, id: "codex", sourceId: "codex", sourceLabel: "Codex" };
    const omp = { ...REPORT, id: "omp", sourceId: "omp", sourceLabel: "OpenAI Codex · OMP" };
    const serverId = "agent-usage-sources";
    const { connection } = await connectUsageHost(serverId, [codex, omp]);
    const select = (cardVisibility: Record<string, boolean>) =>
      queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
        ...DEFAULT_CLIENT_SETTINGS,
        usage: { ...DEFAULT_CLIENT_SETTINGS.usage, cardVisibility },
      });
    select({ omp: false });
    const { result } = connection.render(() => useAgentUsage(serverId, "agent-1"));
    await waitFor(() => expect(result.current).toEqual({ kind: "ready", reports: [codex] }));

    await connection.disconnect();
    select({ omp: false, codex: false });
    await waitFor(() => expect(result.current).toEqual({ kind: "none" }));
    select({ omp: true, codex: false });
    await waitFor(() => expect(result.current).toEqual({ kind: "ready", reports: [omp] }));
  });

  it("keeps cached agent usage reports visible across disconnect and reconnect", async () => {
    const { connection } = await connectUsageHost("agent-usage-kept");
    const { result } = connection.render(() => ({
      view: useAgentUsage("agent-usage-kept", "agent-1"),
      reportsUsage: useHostReportsUsage("agent-usage-kept"),
    }));
    await waitFor(() => expect(result.current.view).toEqual({ kind: "ready", reports: [REPORT] }));
    expect(result.current.reportsUsage).toBe(true);

    await connection.disconnect();
    expect(result.current.view).toEqual({ kind: "ready", reports: [REPORT] });
    expect(result.current.reportsUsage).toBe(true);

    await connection.reconnect();
    expect(result.current.view).toEqual({ kind: "ready", reports: [REPORT] });
  });
});
