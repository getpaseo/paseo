import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  useDaemonAccessWith,
  type DaemonAccess,
  type DaemonAccessClient,
  type DaemonAccessPorts,
} from "./use-daemon-access";

type AccessStatus = Awaited<ReturnType<DaemonAccessClient["getAccessStatus"]>>;

const unused = async (): Promise<never> => {
  throw new Error("not used by this test");
};

/** A daemon that signs this device in as `accountId`, answering status through `answer`. */
function daemonSigningInAs(
  accountId: string,
  answer: (status: AccessStatus) => Promise<AccessStatus> = async (status) => status,
): DaemonAccessClient {
  const status = {
    policy: { mode: "open", relayRequiresAuth: false },
    currentAccount: {
      id: accountId,
      kind: "user",
      label: accountId,
      avatarRevision: null,
      permissions: ["daemon.read"],
    },
  } as unknown as AccessStatus;
  return {
    getAccessStatus: () => answer(status),
    observeAccessAccounts: () => ({
      ready: Promise.resolve(),
      subscribe: (handlers) => {
        handlers.snapshot({ accounts: [], invitations: [] } as never);
        return () => undefined;
      },
      release: async () => undefined,
    }),
    setAccessPolicy: unused,
    revokeAccessCredential: unused,
    revokeAccessAccount: unused,
    revokeAccessInvitation: unused,
    createAccessInvitation: unused,
  };
}

function ports(client: DaemonAccessClient, connectionEpoch: number): DaemonAccessPorts {
  return {
    serverId: "host",
    client,
    isConnected: true,
    connectionEpoch,
    serverInfo: null,
    deviceKeyStore: { peekPublicKeyB64: async () => null },
  };
}

interface Latest {
  access: DaemonAccess | null;
}

function Probe(props: { ports: DaemonAccessPorts; latest: Latest }) {
  props.latest.access = useDaemonAccessWith(props.ports, true);
  return null;
}

function latestAccess(): Latest {
  return { access: null };
}

function createQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

afterEach(cleanup);

describe("useDaemonAccessWith", () => {
  it("does not answer a reconnect as another account with the previous account's status", async () => {
    // One cache for the whole test, as the app has: the reconnect must not read account A's entry.
    const queryClient = createQueryClient();
    const latest = latestAccess();
    const app = (next: DaemonAccessPorts): ReactNode => (
      <QueryClientProvider client={queryClient}>
        <Probe ports={next} latest={latest} />
      </QueryClientProvider>
    );
    const current = () => {
      if (!latest.access) throw new Error("hook has not rendered");
      return latest.access.state;
    };

    const view = render(app(ports(daemonSigningInAs("account-a"), 1)));
    await waitFor(() => expect(current().status).toBe("ready"));
    expect(current()).toMatchObject({ currentAccount: { id: "account-a" } });

    let finishB: () => void = () => undefined;
    const accountB = daemonSigningInAs(
      "account-b",
      (status) => new Promise((resolve) => (finishB = () => resolve(status))),
    );
    await act(async () => view.rerender(app(ports(accountB, 2))));
    expect(current().status).toBe("loading");

    await act(async () => finishB());
    await waitFor(() => expect(current().status).toBe("ready"));
    expect(current()).toMatchObject({ currentAccount: { id: "account-b" } });
  });
});
