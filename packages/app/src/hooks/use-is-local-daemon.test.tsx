// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  useIsConfirmedNotLocalDaemon,
  useIsLocalDaemon,
  useLocalDaemonServerId,
  useLocalDaemonServerIdState,
} from "./use-is-local-daemon";

const queryClients: QueryClient[] = [];

afterEach(() => {
  for (const client of queryClients.splice(0)) client.clear();
  delete window.paseoDesktop;
});

/** The desktop bridge, answering the status command the way the main process does. */
function installDesktopDaemon(initial: { status: string; serverId: string }) {
  let current = initial;
  window.paseoDesktop = {
    invoke: async () => current,
  };
  return {
    report(next: { status: string; serverId: string }) {
      current = next;
    },
  };
}

function renderLocalDaemon(serverId = "srv_local") {
  const client = new QueryClient();
  queryClients.push(client);
  return renderHook(
    () => ({
      state: useLocalDaemonServerIdState(),
      serverId: useLocalDaemonServerId(),
      isLocal: useIsLocalDaemon(serverId),
      isConfirmedNotLocal: useIsConfirmedNotLocalDaemon(serverId),
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  );
}

async function waitForStatusAnswer(): Promise<void> {
  await waitFor(() => expect(queryClients[0].isFetching()).toBe(0));
}

describe("local daemon identity", () => {
  it("stays unresolved while the daemon is starting without a server id, then resolves", async () => {
    const daemon = installDesktopDaemon({ status: "starting", serverId: "" });
    const { result } = renderLocalDaemon();

    await waitForStatusAnswer();
    expect(result.current).toEqual({
      state: { status: "loading" },
      serverId: null,
      isLocal: false,
      isConfirmedNotLocal: false,
    });

    daemon.report({ status: "running", serverId: "srv_local" });

    await waitFor(
      () =>
        expect(result.current).toEqual({
          state: { status: "resolved", serverId: "srv_local" },
          serverId: "srv_local",
          isLocal: true,
          isConfirmedNotLocal: false,
        }),
      { timeout: 3_000 },
    );
  });

  it("reports an errored status without a server id as unknown, not as no local daemon", async () => {
    installDesktopDaemon({ status: "errored", serverId: "" });
    const { result } = renderLocalDaemon();

    await waitForStatusAnswer();
    expect(result.current).toEqual({
      state: { status: "error" },
      serverId: null,
      isLocal: false,
      isConfirmedNotLocal: false,
    });
  });

  it("resolves to no local daemon when it is stopped without a server id", async () => {
    installDesktopDaemon({ status: "stopped", serverId: "" });
    const { result } = renderLocalDaemon();

    await waitForStatusAnswer();
    expect(result.current).toEqual({
      state: { status: "resolved", serverId: null },
      serverId: null,
      isLocal: false,
      isConfirmedNotLocal: true,
    });
  });

  it("resolves a stopped daemon that still has a server id", async () => {
    installDesktopDaemon({ status: "stopped", serverId: "srv_local" });
    const { result } = renderLocalDaemon();

    await waitForStatusAnswer();
    expect(result.current).toEqual({
      state: { status: "resolved", serverId: "srv_local" },
      serverId: "srv_local",
      isLocal: true,
      isConfirmedNotLocal: false,
    });
  });

  it("resolves at once outside the desktop app", () => {
    const { result } = renderLocalDaemon();

    expect(result.current).toEqual({
      state: { status: "resolved", serverId: null },
      serverId: null,
      isLocal: false,
      isConfirmedNotLocal: true,
    });
  });
});
