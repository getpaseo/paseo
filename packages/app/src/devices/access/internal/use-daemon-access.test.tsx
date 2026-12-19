/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDaemonAccess } from "./use-daemon-access";

interface Status {
  policy: unknown;
  currentAccount: { id: string; label: string };
}

const runtime = vi.hoisted(() => ({
  snapshot: null as {
    connectionStatus: "online";
    connectionEpoch: number;
    client: unknown;
  } | null,
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => runtime.snapshot?.client ?? null,
  useHostRuntimeSnapshot: () => runtime.snapshot,
}));
vi.mock("@/devices/device-key-store", () => ({
  getAppDeviceKeyStore: () => ({ peekPublicKeyB64: async () => null }),
}));

function fakeDaemon(getAccessStatus: () => Promise<Status>) {
  return {
    getAccessStatus,
    observeAccessAccounts: () => ({
      ready: Promise.resolve(),
      subscribe: (listener: { snapshot: (value: unknown) => void }) => {
        listener.snapshot({ accounts: [], invitations: [] });
        return () => undefined;
      },
      release: async () => undefined,
    }),
  };
}

function status(accountId: string): Status {
  return {
    policy: { mode: "open", relayRequiresAuth: false },
    currentAccount: { id: accountId, label: accountId },
  };
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useDaemonAccess", () => {
  beforeEach(() => {
    runtime.snapshot = null;
  });

  it("does not answer a reconnect as another account with the previous account's status", async () => {
    runtime.snapshot = {
      connectionStatus: "online",
      connectionEpoch: 1,
      client: fakeDaemon(async () => status("account-a")),
    };
    const { result, rerender } = renderHook(() => useDaemonAccess("host", true), { wrapper });
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    expect(result.current.state).toMatchObject({ currentAccount: { id: "account-a" } });

    let finishB: (value: Status) => void = () => undefined;
    runtime.snapshot = {
      connectionStatus: "online",
      connectionEpoch: 2,
      client: fakeDaemon(() => new Promise<Status>((resolve) => (finishB = resolve))),
    };
    rerender();
    expect(result.current.state.status).toBe("loading");

    finishB(status("account-b"));
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    expect(result.current.state).toMatchObject({ currentAccount: { id: "account-b" } });
  });
});
