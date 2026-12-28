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
  signal: AbortSignal,
): Promise<SnapshotUpdate> {
  const snapshot = await fetchProvidersSnapshot({
    client,
    serverId,
    cwd: normalizeProvidersSnapshotCwd(payload.cwd),
    signal,
    snapshot: { ...payload, requestId: type },
  });
  const { cwd, entries, compactSnapshot, snapshotHash, generatedAt, fetchedAt } = snapshot;
  return {
    type,
    payload: {
      subscriptionId: payload.subscriptionId,
      cwd,
      entries,
      compactSnapshot,
      snapshotHash,
      generatedAt,
      fetchedAt,
    },
  };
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
    closed: source.closed,
    release: () => source.release(),
    subscribe(observer) {
      // Decoding may need a download. A newer update of the same directory replaces one under way.
      const latest = new Map<string | null, AbortController>();
      const deliver = async (message: SnapshotUpdate) => {
        const cwd = normalizeProvidersSnapshotCwd(message.payload.cwd);
        latest.get(cwd)?.abort();
        const controller = new AbortController();
        latest.set(cwd, controller);
        try {
          const decoded = await decodeUpdate(client, serverId, message, controller.signal);
          if (!controller.signal.aborted) observer.update(decoded);
        } catch (error) {
          if (!controller.signal.aborted)
            console.error("Failed to resolve a provider snapshot for a plugin", error);
        } finally {
          if (!controller.signal.aborted) latest.delete(cwd);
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
        for (const controller of latest.values()) controller.abort();
        latest.clear();
        unsubscribe();
      };
    },
  };
}
