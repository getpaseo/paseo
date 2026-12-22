/**
 * @vitest-environment jsdom
 */
import { type PropsWithChildren } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createAppDeviceKeyStore, getAppDeviceKeyStore } from "@/devices/device-key-store";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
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

function memoryDeviceKeys() {
  const values = new Map<string, string>();
  return createAppDeviceKeyStore({
    storage: {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => void values.set(key, value),
      removeItem: async (key) => void values.delete(key),
    },
  });
}

describe("useDaemonAccess", () => {
  it("reads this device's key from the runtime it is rendered under", async () => {
    const deviceKeys = memoryDeviceKeys();
    const ownKey = await savedKey(deviceKeys, "srv_injected");
    await savedKey(getAppDeviceKeyStore(), "srv_injected");
    const store = new HostRuntimeStore({ deviceKeys });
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
    store.dispose();
  });
});
