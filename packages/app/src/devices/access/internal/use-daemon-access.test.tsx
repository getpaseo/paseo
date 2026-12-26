/**
 * @vitest-environment jsdom
 */
import { type PropsWithChildren } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, onTestFinished } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createAppDeviceKeyStore } from "@/devices/device-key-store";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { releasable } from "@/test/releasable";
import { inMemoryDeviceKeyStorage } from "@/test-utils/device-key-storage";
import { resolveAccessState, useDaemonAccess, type AccessSources } from "./use-daemon-access";

type StatusData = NonNullable<AccessSources["statusData"]>;

function status(accountId: string): StatusData {
  return {
    requestId: "request-1",
    policy: { mode: "protected", relayRequiresAuth: false, updatedAt: "2026-12-19T00:00:00Z" },
    currentAccount: {
      id: accountId,
      service: false,
      label: accountId,
      avatarRevision: null,
      permissions: [],
    },
  };
}

function directory(
  epoch: number,
  overrides: Partial<NonNullable<AccessSources["directory"]>> = {},
) {
  return {
    epoch,
    snapshot: { accounts: [] },
    receivedAtMs: 1_000,
    error: null,
    ...overrides,
  };
}

function sources(overrides: Partial<AccessSources>): AccessSources {
  return { epoch: 1, statusData: undefined, statusError: null, directory: null, ...overrides };
}

describe("resolveAccessState", () => {
  it("is loading until both answers arrive", () => {
    expect(resolveAccessState(sources({ statusData: status("a") }))).toEqual({ status: "loading" });
    expect(resolveAccessState(sources({ directory: directory(1) }))).toEqual({ status: "loading" });
  });

  it("is ready with both answers", () => {
    expect(
      resolveAccessState(sources({ statusData: status("a"), directory: directory(1) })),
    ).toMatchObject({ status: "ready", currentAccount: { id: "a" }, directoryReceivedAtMs: 1_000 });
  });

  it("goes back to loading when a reconnect starts and the old directory is the only answer", () => {
    // Account A's directory arrived on connection 1; connection 2 signs in as account B.
    const afterReconnect = sources({ epoch: 2, statusData: undefined, directory: directory(1) });
    expect(resolveAccessState(afterReconnect)).toEqual({ status: "loading" });
    // B's status has arrived but A's successful directory is all there is: it is no answer for B.
    expect(resolveAccessState({ ...afterReconnect, statusData: status("b") })).toEqual({
      status: "loading",
    });
    const failed = directory(1, { error: "closed" });
    expect(
      resolveAccessState({ ...afterReconnect, statusData: status("b"), directory: failed }),
    ).toEqual({ status: "loading" });
  });

  it.each([
    ["status", sources({ statusError: new Error("denied"), directory: directory(1) }), "denied"],
    [
      "directory",
      sources({
        statusData: status("a"),
        directory: directory(1, { snapshot: null, error: "lost" }),
      }),
      "lost",
    ],
  ])("keeps a %s failure when the other answer arrives", (_name, input, message) => {
    expect(resolveAccessState(input)).toEqual({ status: "error", message });
  });

  it("stays ready when a refetch fails but the status is already known", () => {
    expect(
      resolveAccessState(
        sources({
          statusData: status("a"),
          statusError: new Error("blip"),
          directory: directory(1),
        }),
      ).status,
    ).toBe("ready");
  });
});

async function savedKey(store: ReturnType<typeof createAppDeviceKeyStore>, serverId: string) {
  const keypair = store.perDaemon.createKeypair();
  await store.perDaemon.saveKeypair(serverId, keypair);
  return keypair.publicKeyB64;
}

describe("useDaemonAccess", () => {
  it("reads this device's key from the runtime it is rendered under", async () => {
    const deviceKeys = createAppDeviceKeyStore(inMemoryDeviceKeyStorage());
    const ownKey = await savedKey(deviceKeys, "srv_injected");
    const store = new HostRuntimeStore({ deviceKeys });
    onTestFinished(() => store.dispose());
    const queryClient = new QueryClient();
    function Providers({ children }: PropsWithChildren) {
      return (
        <QueryClientProvider client={queryClient}>
          <HostRuntimeStoreProvider store={store}>{children}</HostRuntimeStoreProvider>
        </QueryClientProvider>
      );
    }

    const { result, unmount } = renderHook(() => useDaemonAccess("srv_injected", false), {
      wrapper: Providers,
    });

    await waitFor(() =>
      expect(result.current.deviceKey).toEqual({ status: "ready", publicKeyB64: ownKey }),
    );
    unmount();
  });

  it("waits for fresh access status after reconnect instead of stitching epoch 1 status onto epoch 2 directory, and surfaces epoch 2 status errors", async () => {
    let releaseStatus: (() => void) | null = null;
    let statusAccount = "acct_a";
    let failStatus = false;
    let directoryCalls = 0;

    const observeAccessAccounts: DaemonClient["observeAccessAccounts"] = (listener) => {
      directoryCalls += 1;
      const subscriptionId = `accounts-${directoryCalls}`;
      const snapshot = {
        requestId: `req-${directoryCalls}`,
        subscriptionId,
        accounts: [],
        invitations: [],
      };
      queueMicrotask(() => listener?.(snapshot));
      return {
        subscriptionId,
        ready: Promise.resolve(snapshot),
        subscribe: () => () => {},
        ...releasable(),
      };
    };

    const connection = await connectReconnectingHost({
      serverId: "daemon-access-reconnect",
      features: { daemonAccounts: true },
      answers: {
        observeAccessAccounts,
        getAccessStatus: async () => {
          if (releaseStatus !== null) {
            await new Promise<void>((resolve) => {
              releaseStatus = resolve;
            });
          }
          if (failStatus) throw new Error("epoch 2 access status failed");
          return status(statusAccount);
        },
      },
    });

    const { result } = connection.render(() => useDaemonAccess("daemon-access-reconnect", true));
    await waitFor(() =>
      expect(result.current.state).toMatchObject({
        status: "ready",
        currentAccount: { id: "acct_a" },
      }),
    );

    await connection.disconnect();

    // Hold epoch 2 status while epoch 2 directory resolves immediately.
    statusAccount = "acct_b";
    releaseStatus = () => {};
    await connection.reconnect();
    await waitFor(() => expect(directoryCalls).toBeGreaterThanOrEqual(2));
    // Must stay loading while epoch 2 status is pending — never stitch acct_a onto epoch 2.
    expect(result.current.state).toEqual({ status: "loading" });

    // Releasing epoch 2 status with a failure must surface status: "error" instead of stale acct_a.
    failStatus = true;
    const release = releaseStatus;
    releaseStatus = null;
    release?.();
    await waitFor(
      () =>
        expect(result.current.state).toEqual({
          status: "error",
          message: "epoch 2 access status failed",
        }),
      { timeout: 3_000 },
    );
  });
});
