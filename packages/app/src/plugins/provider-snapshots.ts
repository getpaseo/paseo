// The app's connection leaves provider snapshots encoded (`providerSnapshots: "wire"`) and
// its own screens decode them through the catalog cache. Plugins share that connection, so what
// they read and observe goes through the same decoder.
import type { OwnedSubscription } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { fetchProvidersSnapshot, normalizeProvidersSnapshotCwd } from "@/data/providers-snapshot";

type SnapshotClient = Pick<DaemonClient, "getProvidersSnapshot">;
type SnapshotOptions = Parameters<DaemonClient["getProvidersSnapshot"]>[0];
type SnapshotUpdate = Extract<SessionOutboundMessage, { type: "providers_snapshot_update" }>;

export async function readDecodedProvidersSnapshot(
  client: SnapshotClient,
  serverId: string,
  options?: SnapshotOptions,
): ReturnType<DaemonClient["getProvidersSnapshot"]> {
  return fetchProvidersSnapshot({
    client,
    serverId,
    cwd: normalizeProvidersSnapshotCwd(options?.cwd),
    snapshot: await client.getProvidersSnapshot(options),
  });
}

async function decodeUpdate(
  client: SnapshotClient,
  serverId: string,
  { type, payload }: SnapshotUpdate,
): Promise<SnapshotUpdate> {
  const { entries, compactSnapshot } = await fetchProvidersSnapshot({
    client,
    serverId,
    cwd: normalizeProvidersSnapshotCwd(payload.cwd),
    snapshot: { ...payload, requestId: type },
  });
  return { type, payload: { ...payload, entries, compactSnapshot } };
}

export function decodeProviderSnapshotUpdates<T>(
  client: SnapshotClient,
  serverId: string,
  source: OwnedSubscription<T>,
): OwnedSubscription<T> {
  return {
    get subscriptionId() {
      return source.subscriptionId;
    },
    ready: source.ready,
    release: () => source.release(),
    subscribe(observer) {
      // Decoding may need a download. A newer update of the same directory replaces one under way.
      const latest = new Map<string | undefined, SnapshotUpdate>();
      const deliver = async (message: SnapshotUpdate) => {
        const { cwd } = message.payload;
        latest.set(cwd, message);
        try {
          const decoded = await decodeUpdate(client, serverId, message);
          if (latest.get(cwd) === message) observer.update(decoded);
        } catch (error) {
          if (latest.get(cwd) === message)
            console.error("Failed to resolve a provider snapshot for a plugin", error);
        } finally {
          if (latest.get(cwd) === message) latest.delete(cwd);
        }
      };
      const unsubscribe = source.subscribe({
        snapshot: (snapshot) => observer.snapshot(snapshot),
        update: (message) => {
          if (message.type === "providers_snapshot_update") void deliver(message);
          else observer.update(message);
        },
        binary: (payload) => observer.binary?.(payload),
        error: (error) => observer.error?.(error),
      });
      return () => {
        latest.clear();
        unsubscribe();
      };
    },
  };
}
