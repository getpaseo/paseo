// Writes to a field of one provider's config that the host replaces whole, such as `env`.
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { MutationObserver, type MutationKey, type QueryClient } from "@tanstack/react-query";
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";

export interface ProviderWriteHost {
  serverId: string;
  providerId: string;
  /** Holds the host's config as last answered. */
  queryClient: QueryClient;
  client: Pick<DaemonClient, "patchDaemonConfig"> | null;
  /** Said when there is no host to write to, or its config has not loaded. */
  unavailableMessage: string;
}

interface ProviderEntryWrite<Change> {
  /** Writes of one kind to one provider run one at a time. */
  kind: string;
  mutationKey?: MutationKey;
  buildPatch: (
    stored: MutableDaemonConfig["providers"][string] | undefined,
    change: Change,
  ) => NonNullable<MutableDaemonConfigPatch["providers"]>[string];
}

/**
 * The patch carries the whole field, so it is built from the host's latest answer. Running one write
 * at a time, across every form that makes them, lets each read what the one before it stored.
 */
export function createProviderEntryWriter<Change>(
  { serverId, providerId, queryClient, client, unavailableMessage }: ProviderWriteHost,
  { kind, mutationKey, buildPatch }: ProviderEntryWrite<Change>,
): (change: Change) => Promise<void> {
  const scope = { id: `${kind}:${serverId}:${providerId}` };
  return (change) => {
    const write = new MutationObserver<void, Error, Change>(queryClient, {
      mutationKey,
      scope,
      // The host may be on this machine or the local network while the browser reports offline.
      networkMode: "always",
      mutationFn: async (next) => {
        const config = queryClient.getQueryData<MutableDaemonConfig>(
          daemonConfigQueryKey(serverId),
        );
        // Without the stored field, the write would erase everything else in it.
        if (!client || !config) throw new Error(unavailableMessage);
        const patch = buildPatch(config.providers?.[providerId], next);
        await patchDaemonConfig({
          client,
          queryClient,
          serverId,
          patch: { providers: { [providerId]: patch } },
        });
      },
    });
    return write.mutate(change);
  };
}
