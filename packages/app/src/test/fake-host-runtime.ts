import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { HostRuntimeSnapshot, HostRuntimeStore } from "@/runtime/host-runtime";

/** Minimal host entry for observer and hook tests that supply fake host clients. */
export interface FakeRuntimeHost<TClient = unknown> {
  client: TClient | null;
  online?: boolean;
}

type FakeRuntimeSnapshot = Pick<HostRuntimeSnapshot, "serverId" | "client" | "connectionStatus">;

type FakeRuntimeSlice = Pick<HostRuntimeStore, "subscribe" | "getClient"> & {
  getSnapshot(serverId: string): FakeRuntimeSnapshot | undefined;
};

/**
 * A single typed `HostRuntimeStore` test slice backed by explicit fake hosts, for tests that do
 * not mount a live daemon connection. Kept free of runtime imports so jsdom unit tests can reuse
 * it without pulling in UI dependencies.
 */
export function fakeHostRuntime<TClient = unknown>(
  hosts: Readonly<Record<string, FakeRuntimeHost<TClient>>>,
): HostRuntimeStore {
  // Snapshots must keep stable object identity because `useSyncExternalStore` compares by ref.
  const snapshots = new Map<string, FakeRuntimeSnapshot>();
  for (const [serverId, host] of Object.entries(hosts)) {
    snapshots.set(serverId, {
      serverId,
      client: host.client as DaemonClient | null,
      connectionStatus: (host.online ?? true) ? "online" : "offline",
    });
  }
  const slice: FakeRuntimeSlice = {
    subscribe: () => () => {},
    getClient: (serverId) => snapshots.get(serverId)?.client ?? null,
    getSnapshot: (serverId) => snapshots.get(serverId),
  };
  return slice as unknown as HostRuntimeStore;
}
