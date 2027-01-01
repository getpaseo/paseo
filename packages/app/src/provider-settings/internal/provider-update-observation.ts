import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProviderInstallationUpdate } from "@getpaseo/protocol/messages";
import { applyProviderUpdateProgress } from "@/components/provider-update-progress";

export type ObserveClient = Pick<DaemonClient, "observeProviderUpdates">;

export interface ProviderUpdateObserver {
  onState: (update: ProviderInstallationUpdate | null) => void;
  onError?: (failure: unknown) => void;
}

interface SharedObservation {
  subscription: ReturnType<ObserveClient["observeProviderUpdates"]>;
  listeners: Set<ProviderUpdateObserver>;
  hasValue: boolean;
  current: ProviderInstallationUpdate | null;
  detach: () => void;
}

// Keyed by client object so a reconnect that replaces the client never clobbers active entries.
const observationsByClient = new WeakMap<ObserveClient, Map<string, SharedObservation>>();

function getOrCreateObservation(client: ObserveClient, provider: string): SharedObservation {
  let byProvider = observationsByClient.get(client);
  if (!byProvider) {
    byProvider = new Map<string, SharedObservation>();
    observationsByClient.set(client, byProvider);
  }
  const existing = byProvider.get(provider);
  if (existing) return existing;

  const entry: SharedObservation = {
    subscription: client.observeProviderUpdates(provider),
    listeners: new Set<ProviderUpdateObserver>(),
    hasValue: false,
    current: null,
    detach: () => {},
  };
  const notify = () => {
    for (const listener of entry.listeners) {
      listener.onState(entry.current);
    }
  };
  byProvider.set(provider, entry);
  entry.detach = entry.subscription.subscribe({
    snapshot: (response) => {
      entry.hasValue = true;
      entry.current = response.update;
      notify();
    },
    update: (message) => {
      if (message.type === "provider.installation.update.cleared") {
        const { operationId } = message.payload;
        if (entry.current?.operation.id !== operationId) return;
        entry.hasValue = true;
        entry.current = null;
        notify();
        return;
      }
      if (message.type !== "provider.installation.update.progress") return;
      entry.hasValue = true;
      entry.current = applyProviderUpdateProgress(entry.current, message.payload);
      notify();
    },
    error: (failure) => {
      for (const listener of entry.listeners) {
        listener.onError?.(failure);
      }
    },
  });
  return entry;
}

/**
 * Shares one `observeProviderUpdates(provider)` subscription across mounted consumers of the same
 * `(client, provider)` (for example a list row and its detail view) and releases it once the last
 * consumer unsubscribes.
 */
export function subscribeProviderUpdates(
  client: ObserveClient,
  provider: string,
  observer: ProviderUpdateObserver,
): () => void {
  const entry = getOrCreateObservation(client, provider);
  entry.listeners.add(observer);
  if (entry.hasValue) {
    observer.onState(entry.current);
  }
  return () => {
    if (!entry.listeners.delete(observer)) return;
    if (entry.listeners.size > 0) return;
    const byProvider = observationsByClient.get(client);
    if (byProvider?.get(provider) === entry) {
      byProvider.delete(provider);
      if (byProvider.size === 0) observationsByClient.delete(client);
    }
    entry.detach();
    void entry.subscription
      .release()
      .catch((failure) => console.warn("Failed to release provider update observation", failure));
  };
}
