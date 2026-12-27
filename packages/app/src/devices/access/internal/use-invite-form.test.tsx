/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  encodeConnectionOffer,
  parseConnectionOfferFromUrl,
} from "@getpaseo/protocol/connection-offer";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { act, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { accessStatusQueryKey } from "@/data/access-status";
import { queryClient } from "@/data/query-client";
import { releasable } from "@/test/releasable";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import type { InviteFlow } from "./invite-form-model";
import { useInviteForm } from "./use-invite-form";

type DaemonStatus = Awaited<ReturnType<DaemonClient["getDaemonStatus"]>>;
type AccessStatus = Awaited<ReturnType<DaemonClient["getAccessStatus"]>>;
type PairingOffer = Awaited<ReturnType<DaemonClient["getDaemonPairingOffer"]>>;
type Invitation = Awaited<ReturnType<DaemonClient["createAccessInvitation"]>>;

const CONNECT_SELF: InviteFlow = { kind: "connect_device", targetAccount: null };
const INVITE_SOMEONE: InviteFlow = { kind: "invite_someone" };

/** An account directory that never answers: these tests only need the form to follow one. */
const silentDirectory: DaemonClient["observeAccessAccounts"] = () => ({
  subscriptionId: "accounts",
  ready: new Promise(() => {}),
  subscribe: () => () => {},
  ...releasable(),
});

/** A reply the test holds back until it calls `answer`. */
function heldReply() {
  let answer = () => {};
  const answering = new Promise<void>((resolve) => {
    answer = resolve;
  });
  return { answering, answer };
}

function pairingUrlOn(relayEndpoint: string): string {
  const offer = encodeConnectionOffer({
    v: 2,
    serverId: "invite-form",
    daemonPublicKeyB64: "aaaa",
    relay: { endpoint: relayEndpoint },
  });
  return `https://app.paseo.sh/#offer=${offer}`;
}

/** The invite form open on a host this test can take away and bring back. */
async function openFormOnHost(input: {
  flow?: InviteFlow;
  features?: ServerInfoStatusPayload["features"];
  answers: Partial<DaemonClient>;
}) {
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
    features: input.features,
    answers: {
      getAccessStatus: async () =>
        ({ requestId: "access", currentAccount: { id: "account-a" } }) as AccessStatus,
      observeAccessAccounts: silentDirectory,
      createAccessInvitation,
      ...input.answers,
    },
  });
  const flow = input.flow ?? INVITE_SOMEONE;
  const { result } = connection.render(() => useInviteForm("invite-form", flow));
  if (flow.kind === "invite_someone") {
    await waitFor(() => expect(result.current.state.canSubmit).toBe(true));
  } else {
    await waitFor(() => expect(result.current.state.step).toBe("share"));
  }
  return { connection, result, createAccessInvitation };
}

describe("useInviteForm", () => {
  it("makes no invite after a reconnect until the host has said how to reach it", async () => {
    const host = { listen: "192.168.1.4:6767", answering: Promise.resolve() };
    const { connection, result, createAccessInvitation } = await openFormOnHost({
      answers: {
        getDaemonStatus: async () => {
          await host.answering;
          return { requestId: "status", listen: host.listen } as DaemonStatus;
        },
      },
    });
    act(() => result.current.model.setName("Alex"));

    await connection.disconnect();
    expect(result.current.state.connections).toEqual(["direct"]);
    expect(result.current.state.canSubmit).toBe(false);

    host.listen = "192.168.1.9:6767";
    const status = heldReply();
    host.answering = status.answering;
    await connection.reconnect();
    await act(() => result.current.model.submit());
    expect(createAccessInvitation).not.toHaveBeenCalled();
    expect(result.current.state.connections).toEqual(["direct"]);

    status.answer();
    await waitFor(() => expect(result.current.state.canSubmit).toBe(true));
    await act(() => result.current.model.submit());
    expect(result.current.state).toMatchObject({
      step: "share",
      link: expect.stringContaining("192.168.1.9:6767"),
    });
  });

  it("invites the account signed in after a reconnect when creating a new Connect another device invite", async () => {
    const host = { accountId: "account-a", answering: Promise.resolve() };
    const { connection, result, createAccessInvitation } = await openFormOnHost({
      flow: CONNECT_SELF,
      answers: {
        getDaemonStatus: async () =>
          ({ requestId: "status", listen: "192.168.1.4:6767" }) as DaemonStatus,
        getAccessStatus: async () => {
          await host.answering;
          return { requestId: "access", currentAccount: { id: host.accountId } } as AccessStatus;
        },
      },
    });
    expect(createAccessInvitation).toHaveBeenCalledTimes(1);
    expect(createAccessInvitation).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetAccountId: "account-a" }),
    );

    await connection.disconnect();
    host.accountId = "account-b";
    const access = heldReply();
    host.answering = access.answering;
    await connection.reconnect();
    await waitFor(() => expect(queryClient.isFetching()).toBe(1));
    act(() => result.current.model.startOver());
    expect(createAccessInvitation).toHaveBeenCalledTimes(1);

    access.answer();
    await waitFor(() => expect(createAccessInvitation).toHaveBeenCalledTimes(2));
    expect(createAccessInvitation).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetAccountId: "account-b" }),
    );
  });

  it("stays ready while the host rereads its access rules on the same connection", async () => {
    const host = { answering: Promise.resolve() };
    const { result } = await openFormOnHost({
      answers: {
        getDaemonStatus: async () =>
          ({ requestId: "status", listen: "192.168.1.4:6767" }) as DaemonStatus,
        getAccessStatus: async () => {
          await host.answering;
          return { requestId: "access", currentAccount: { id: "account-a" } } as AccessStatus;
        },
      },
    });

    const access = heldReply();
    host.answering = access.answering;
    act(() => {
      void queryClient.invalidateQueries({ queryKey: accessStatusQueryKey("invite-form") });
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(1));
    expect(result.current.state.canSubmit).toBe(true);
    access.answer();
  });

  it("makes no relay invite after a reconnect until the host has sent its current offer", async () => {
    const host = { relayEndpoint: "old.relay.example:443", answering: Promise.resolve() };
    const { connection, result, createAccessInvitation } = await openFormOnHost({
      features: { daemonStatusRpc: true },
      answers: {
        getDaemonStatus: async () => ({ requestId: "status", listen: null }) as DaemonStatus,
        getDaemonPairingOffer: async () => {
          await host.answering;
          const url = pairingUrlOn(host.relayEndpoint);
          return { requestId: "offer", relayEnabled: true, url } as PairingOffer;
        },
      },
    });
    expect(result.current.state.connection).toBe("relay");
    act(() => result.current.model.setName("Alex"));

    await connection.disconnect();
    host.relayEndpoint = "new.relay.example:443";
    const offer = heldReply();
    host.answering = offer.answering;
    await connection.reconnect();
    await waitFor(() => expect(queryClient.isFetching()).toBe(1));
    await act(() => result.current.model.submit());
    expect(createAccessInvitation).not.toHaveBeenCalled();

    offer.answer();
    await waitFor(() => expect(result.current.state.canSubmit).toBe(true));
    await act(() => result.current.model.submit());
    const share = result.current.state;
    expect(share.step).toBe("share");
    const link = share.step === "share" ? (share.link ?? "") : "";
    expect(parseConnectionOfferFromUrl(link)?.relay.endpoint).toBe("new.relay.example:443");
  });

  it("surfaces a failed account lookup on Connect another device and retries cleanly", async () => {
    let shouldFail = true;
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
      serverId: "invite-form-account-error",
      answers: {
        getDaemonStatus: async () =>
          ({ requestId: "status", listen: "192.168.1.4:6767" }) as DaemonStatus,
        getAccessStatus: async () => {
          if (shouldFail) throw new Error("Account lookup failed");
          return {
            requestId: "access",
            currentAccount: { id: "account-delegated" },
          } as AccessStatus;
        },
        observeAccessAccounts: silentDirectory,
        createAccessInvitation,
      },
    });
    const { result } = connection.render(() =>
      useInviteForm("invite-form-account-error", CONNECT_SELF),
    );
    await waitFor(
      () =>
        expect(result.current.state).toMatchObject({
          step: "form",
          submitError: { kind: "failed", message: "Account lookup failed" },
          retry: "ready",
        }),
      { timeout: 3_000 },
    );
    expect(createAccessInvitation).not.toHaveBeenCalled();

    shouldFail = false;
    act(() => result.current.model.startOver());
    await waitFor(() => expect(result.current.state.step).toBe("share"));
    expect(createAccessInvitation).toHaveBeenCalledTimes(1);
    expect(createAccessInvitation).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetAccountId: "account-delegated" }),
    );
  });

  it("keeps Invite someone submittable with name and role retained when getAccessStatus fails after reconnect", async () => {
    let failAccess = false;
    const { connection, result, createAccessInvitation } = await openFormOnHost({
      flow: INVITE_SOMEONE,
      answers: {
        getDaemonStatus: async () =>
          ({ requestId: "status", listen: "192.168.1.4:6767" }) as DaemonStatus,
        getAccessStatus: async () => {
          if (failAccess) throw new Error("Access status failed after reconnect");
          return { requestId: "access", currentAccount: { id: "account-a" } } as AccessStatus;
        },
      },
    });

    act(() => {
      result.current.model.setName("Alex");
      result.current.model.setRole("owner");
    });

    await connection.disconnect();
    expect(result.current.state.canSubmit).toBe(false);

    failAccess = true;
    await connection.reconnect();
    await waitFor(() => expect(result.current.state.canSubmit).toBe(true), { timeout: 3_000 });
    expect(result.current.state).toMatchObject({
      step: "form",
      name: "Alex",
      role: "owner",
      submitError: null,
    });

    await act(() => result.current.model.submit());
    expect(createAccessInvitation).toHaveBeenCalledTimes(1);
    expect(result.current.state).toMatchObject({
      step: "share",
      recipient: "Alex",
      role: "owner",
    });
  });

  it("lets Connect a device for a selected person auto-create even if getAccessStatus fails", async () => {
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
      serverId: "invite-form-target-account-no-status",
      answers: {
        getDaemonStatus: async () =>
          ({ requestId: "status", listen: "192.168.1.4:6767" }) as DaemonStatus,
        getAccessStatus: async () => {
          throw new Error("Access status unavailable");
        },
        observeAccessAccounts: silentDirectory,
        createAccessInvitation,
      },
    });
    const { result } = connection.render(() =>
      useInviteForm("invite-form-target-account-no-status", {
        kind: "connect_device",
        targetAccount: { id: "account-alex", label: "Alex", role: "collaborator" },
      }),
    );
    await waitFor(() => expect(result.current.state.step).toBe("share"));
    expect(createAccessInvitation).toHaveBeenCalledTimes(1);
    expect(createAccessInvitation).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetAccountId: "account-alex" }),
    );
  });
});
