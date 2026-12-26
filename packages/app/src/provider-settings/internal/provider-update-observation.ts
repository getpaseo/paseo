import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProviderInstallationUpdate } from "@getpaseo/protocol/messages";
import type { QueryClient } from "@tanstack/react-query";
import { applyProviderUpdateProgress } from "@/components/provider-update-progress";
import { askProviderInstallationAgain } from "@/data/provider-installation";

type ObserveClient = Pick<DaemonClient, "observeProviderUpdates">;

interface SharedObservation {
  client: ObserveClient;
  currentUpdate: ProviderInstallationUpdate | null;
  runningId: string | null;
  listeners: Set<() => void>;
  detach: () => void;
  release: () => Promise<void>;
  released: boolean;
}

// Scoped per QueryClient so parallel tests and separate app roots never share state.
const registries = new WeakMap<QueryClient, Map<string, SharedObservation>>();

function registryFor(queryClient: QueryClient): Map<string, SharedObservation> {
  let registry = registries.get(queryClient);
  if (!registry) {
    registry = new Map();
    registries.set(queryClient, registry);
  }
  return registry;
}

function observationKey(serverId: string, provider: string): string {
  return JSON.stringify([serverId, provider]);
}

function notify(observation: SharedObservation): void {
  for (const listener of observation.listeners) {
    listener();
  }
}

function startObservation(
  queryClient: QueryClient,
  client: ObserveClient,
  serverId: string,
  provider: string,
): SharedObservation {
  const subscription = client.observeProviderUpdates(provider);
  const observation: SharedObservation = {
    client,
    currentUpdate: null,
    runningId: null,
    listeners: new Set(),
    detach: () => {},
    release: () => subscription.release(),
    released: false,
  };

  // The update this observation saw running. Its success arrives as live progress, or as the
  // snapshot a reconnect delivers when the progress was missed; either way the host dropped its
  // cached answers, so read the new version and update state once.
  const follow = (operation: ProviderInstallationUpdate["operation"] | undefined) => {
    if (!operation) return;
    if (operation.status === "running") {
      observation.runningId = operation.id;
      return;
    }
    if (operation.id !== observation.runningId) return;
    observation.runningId = null;
    if (operation.status !== "succeeded") return;
    askProviderInstallationAgain(queryClient, serverId, provider);
  };

  observation.detach = subscription.subscribe({
    snapshot: (response) => {
      if (observation.released) return;
      observation.currentUpdate = response.update;
      notify(observation);
      follow(response.update?.operation);
    },
    update: (message) => {
      if (observation.released) return;
      if (message.type === "provider.installation.update.cleared") {
        const { operationId } = message.payload;
        if (observation.currentUpdate?.operation.id !== operationId) return;
        observation.currentUpdate = null;
        notify(observation);
        return;
      }
      if (message.type !== "provider.installation.update.progress") return;
      observation.currentUpdate = applyProviderUpdateProgress(
        observation.currentUpdate,
        message.payload,
      );
      notify(observation);
      follow(message.payload.operation);
    },
    error: (failure) => console.warn("Failed to observe provider updates", failure),
  });

  return observation;
}

/**
 * Returns the shared observation for `(serverId, provider)` on `client`, opening it on the first
 * subscriber and releasing it when the last subscriber leaves.
 */
export function acquireProviderUpdateObservation(input: {
  queryClient: QueryClient;
  client: ObserveClient;
  serverId: string;
  provider: string;
  listener: () => void;
}): () => void {
  const { queryClient, client, serverId, provider, listener } = input;
  const registry = registryFor(queryClient);
  const key = observationKey(serverId, provider);
  let observation = registry.get(key);
  if (!observation || observation.client !== client) {
    observation = startObservation(queryClient, client, serverId, provider);
    registry.set(key, observation);
  }
  const active = observation;
  active.listeners.add(listener);

  return () => {
    active.listeners.delete(listener);
    if (active.listeners.size > 0) return;
    active.released = true;
    if (registry.get(key) === active) {
      registry.delete(key);
    }
    active.detach();
    void active
      .release()
      .catch((failure) => console.warn("Failed to release provider update observation", failure));
  };
}

/** Reads the latest update known for `(serverId, provider)` without opening a subscription. */
export function readProviderUpdateSnapshot(
  queryClient: QueryClient,
  client: ObserveClient | null,
  serverId: string,
  provider: string,
): ProviderInstallationUpdate | null {
  if (!client) return null;
  const observation = registries.get(queryClient)?.get(observationKey(serverId, provider));
  if (!observation || observation.client !== client) return null;
  return observation.currentUpdate;
}

/** Publishes a newly started update to every subscriber watching `(serverId, provider)`. */
export function publishStartedProviderUpdate(
  queryClient: QueryClient,
  client: ObserveClient | null,
  serverId: string,
  provider: string,
  update: ProviderInstallationUpdate,
): void {
  if (!client) return;
  const observation = registries.get(queryClient)?.get(observationKey(serverId, provider));
  if (!observation || observation.client !== client) return;
  // Progress for this operation may already have arrived; keep the further-along copy.
  if (observation.currentUpdate?.operation.id === update.operation.id) return;
  observation.currentUpdate = update;
  notify(observation);
}
