import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { desktopDaemonStatusQuery, recordDesktopDaemonStatus } from "./daemon-status-query";
import type { DesktopDaemonStatus } from "./desktop-daemon";

function daemonStatus(overrides: Partial<DesktopDaemonStatus>): DesktopDaemonStatus {
  return {
    serverId: "srv_mine",
    status: "running",
    listen: null,
    hostname: null,
    pid: null,
    home: "",
    version: null,
    desktopManaged: true,
    ownedByDesktop: true,
    startedAt: null,
    error: null,
    ...overrides,
  };
}

const running = daemonStatus({ serverId: " srv_mine " });
const stopped = daemonStatus({ status: "stopped", serverId: "" });

describe("desktopDaemonStatusQuery", () => {
  let queryClient: QueryClient;
  beforeEach(() => {
    queryClient = new QueryClient();
  });
  afterEach(() => {
    queryClient.clear();
  });

  it("keeps the last status and id it was told over a failed read and a stop", async () => {
    const reads = [
      async () => running,
      async () => Promise.reject(new Error("IPC is gone")),
      async () => stopped,
    ];
    const query = desktopDaemonStatusQuery(queryClient, () => reads.shift()!());

    await queryClient.fetchQuery(query);
    await expect(queryClient.fetchQuery(query)).resolves.toEqual({
      status: running,
      failure: "IPC is gone",
      knownServerId: "srv_mine",
    });
    await expect(queryClient.fetchQuery(query)).resolves.toEqual({
      status: stopped,
      failure: null,
      knownServerId: "srv_mine",
    });
  });

  it("does not let an older read overwrite what stopping the daemon returned", async () => {
    let answer: (status: DesktopDaemonStatus) => void = () => undefined;
    const query = desktopDaemonStatusQuery(
      queryClient,
      () => new Promise<DesktopDaemonStatus>((resolve) => (answer = resolve)),
    );
    recordDesktopDaemonStatus(queryClient, running);
    const older = queryClient.fetchQuery(query);

    recordDesktopDaemonStatus(queryClient, stopped);
    answer(running);
    await older;

    expect(queryClient.getQueryData(query.queryKey)).toEqual({
      status: stopped,
      failure: null,
      knownServerId: "srv_mine",
    });
  });
});
