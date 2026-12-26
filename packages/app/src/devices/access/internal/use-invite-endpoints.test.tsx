/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useInviteEndpoints } from "./use-invite-endpoints";

type DaemonStatus = Awaited<ReturnType<DaemonClient["getDaemonStatus"]>>;
type AccessStatus = Awaited<ReturnType<DaemonClient["getAccessStatus"]>>;

describe("useInviteEndpoints", () => {
  it("keeps the ways to reach the host and the signed-in account while it is away", async () => {
    const host = { listen: "192.168.1.4:6767" };
    const connection = await connectReconnectingHost({
      serverId: "invite-endpoints",
      answers: {
        getDaemonStatus: async () => ({ requestId: "status", listen: host.listen }) as DaemonStatus,
        getAccessStatus: async () =>
          ({
            requestId: "access",
            policy: {
              mode: "open",
              relayRequiresAuth: false,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            currentAccount: { id: "account-a" },
          }) as AccessStatus,
      },
    });
    const { result, renders } = connection.render(() => useInviteEndpoints("invite-endpoints"));
    const addresses = () => result.current.endpoints?.directEndpoints.map((e) => e.hostPort);
    await waitFor(() => expect(addresses()).toEqual(["192.168.1.4:6767"]));
    await waitFor(() => expect(result.current.currentAccountId).toBe("account-a"));
    const rendersBeforeDisconnect = renders.length;

    await connection.disconnect();
    expect(addresses()).toEqual(["192.168.1.4:6767"]);
    expect(result.current.currentAccountId).toBe("account-a");

    host.listen = "192.168.1.9:6767";
    await connection.reconnect();
    await waitFor(() => expect(addresses()).toEqual(["192.168.1.9:6767"]));

    for (const render of renders.slice(rendersBeforeDisconnect)) {
      expect(render.endpoints).not.toBeNull();
      expect(render.currentAccountId).toBe("account-a");
    }
  });
});
