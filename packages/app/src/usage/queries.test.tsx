/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useUsageHostReports } from "./queries";

type UsageList = Awaited<ReturnType<DaemonClient["listUsageReports"]>>;

const REPORT = {
  id: "report",
  account: {},
  fetchedAt: "2026-12-01T00:00:00.000Z",
  sourceId: "claude",
  sourceLabel: "Claude",
  report: { status: "available" as const, windows: [] },
};

async function connectUsageHost(serverId: string) {
  const host = { reads: 0 };
  const connection = await connectReconnectingHost({
    serverId,
    features: { usageSources: true },
    answers: {
      listUsageReports: async () => {
        host.reads += 1;
        return { requestId: "usage", reports: [REPORT] } as UsageList;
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
