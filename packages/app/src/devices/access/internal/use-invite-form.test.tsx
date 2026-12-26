/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { releasable } from "@/test/releasable";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useInviteForm } from "./use-invite-form";

type DaemonStatus = Awaited<ReturnType<DaemonClient["getDaemonStatus"]>>;
type AccessStatus = Awaited<ReturnType<DaemonClient["getAccessStatus"]>>;
type Invitation = Awaited<ReturnType<DaemonClient["createAccessInvitation"]>>;

/** An account directory that never answers: these tests only need the form to follow one. */
const silentDirectory = (() => ({
  subscriptionId: "accounts",
  ready: new Promise(() => {}),
  subscribe: () => () => {},
  ...releasable(),
})) as unknown as DaemonClient["observeAccessAccounts"];

describe("useInviteForm", () => {
  it("makes no invite after a reconnect until the host has said how to reach it", async () => {
    const host = { listen: "192.168.1.4:6767", answering: Promise.resolve() };
    const createAccessInvitation = vi.fn(
      async () =>
        ({
          token: "invite-token",
          invitation: {
            createdAt: "2026-12-01T00:00:00.000Z",
            expiresAt: "2026-12-01T00:10:00.000Z",
          },
        }) as Invitation,
    );
    const connection = await connectReconnectingHost({
      serverId: "invite-form",
      answers: {
        getDaemonStatus: async () => {
          await host.answering;
          return { requestId: "status", listen: host.listen } as DaemonStatus;
        },
        getAccessStatus: async () =>
          ({ requestId: "access", currentAccount: { id: "account-a" } }) as AccessStatus,
        observeAccessAccounts: silentDirectory,
        createAccessInvitation,
      },
    });
    const { result } = connection.render(() => useInviteForm("invite-form", null));
    await waitFor(() => expect(result.current.state.canSubmit).toBe(true));

    await connection.disconnect();
    expect(result.current.state.connections).toEqual(["direct"]);
    expect(result.current.state.canSubmit).toBe(false);

    host.listen = "192.168.1.9:6767";
    let answer = () => {};
    host.answering = new Promise((resolve) => {
      answer = resolve;
    });
    await connection.reconnect();
    await act(() => result.current.model.submit());
    expect(createAccessInvitation).not.toHaveBeenCalled();
    expect(result.current.state.connections).toEqual(["direct"]);

    answer();
    await waitFor(() => expect(result.current.state.canSubmit).toBe(true));
    await act(() => result.current.model.submit());
    expect(result.current.state).toMatchObject({
      step: "share",
      link: expect.stringContaining("192.168.1.9:6767"),
    });
  });
});
