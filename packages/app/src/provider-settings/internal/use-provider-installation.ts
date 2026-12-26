import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type {
  ProviderInstallationState,
  ProviderUpdateAction,
  ProviderUpdatesState,
} from "@/components/provider-installation-section";
import { useHostQuery } from "@/data/host-query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  installationQuery,
  readBeforeAsking,
  readInstallation,
  readUpdates,
  updateCheckQuery,
  type InstallationSubject,
} from "./installation-answers";
import type { ProviderEntry } from "./provider-config";
import {
  acquireProviderUpdateObservation,
  publishStartedProviderUpdate,
  readProviderUpdateSnapshot,
} from "./provider-update-observation";

export interface ProviderInstallationRead {
  state: ProviderInstallationState;
  updates: ProviderUpdatesState;
  /** For the page to show while the host's snapshot still says it would refuse to be asked. */
  beforeAsking: { state: ProviderInstallationState; updates: ProviderUpdatesState };
  /** Absent when the host cannot report provider installations. */
  action: ProviderUpdateAction | undefined;
  /**
   * Ask the provider again, skipping the host's caches. The last answers stay on screen until the
   * new ones arrive, which is when this resolves.
   */
  refresh: () => Promise<void>;
}

/**
 * Reads a provider's installation from hosts that advertise `providerInstallation`. The update
 * check is a separate request that starts once the provider reports itself installed, so the
 * installed version never waits on it.
 */
export function useProviderInstallation(input: {
  serverId: string;
  provider: string;
  /** The provider in the host's snapshot, or null until it arrives. */
  entry: ProviderEntry | null;
}): ProviderInstallationRead {
  const { serverId, provider, entry } = input;
  const supported = useHostFeature(serverId, "providerInstallation");
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const subject: InstallationSubject = {
    serverId,
    provider,
    entry,
    supported,
    client,
    disconnectedMessage: t("workspace.terminal.hostDisconnected"),
  };

  const inspection = installationQuery(subject);
  const installationQueryResult = useHostQuery(inspection);
  const state = readInstallation(queryClient, subject, installationQueryResult);
  const updateCheck = updateCheckQuery(subject, state);
  const updatesQueryResult = useHostQuery(updateCheck);
  const updates = readUpdates(queryClient, subject, state, updatesQueryResult);
  const beforeAsking = readBeforeAsking(queryClient, subject);

  // An update already running is followed even while the provider waits for a secret.
  const observes = supported && entry !== null && Boolean(client);
  const subscribeUpdates = useCallback(
    (listener: () => void) => {
      if (!observes || !client) return () => {};
      return acquireProviderUpdateObservation({
        queryClient,
        client,
        serverId,
        provider,
        listener,
      });
    },
    [client, observes, provider, queryClient, serverId],
  );
  const getUpdateSnapshot = useCallback(
    () => (observes ? readProviderUpdateSnapshot(queryClient, client, serverId, provider) : null),
    [client, observes, provider, queryClient, serverId],
  );
  const currentUpdate = useSyncExternalStore(
    subscribeUpdates,
    getUpdateSnapshot,
    getUpdateSnapshot,
  );
  const startUpdate = useMutation({
    mutationFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const result = await client.updateProvider(provider);
      if (result.error) throw new Error(result.error);
      return result.update;
    },
    onSuccess: (update) => {
      if (!update) return;
      publishStartedProviderUpdate(queryClient, client, serverId, provider, update);
    },
  });
  const { mutate: mutateStartUpdate } = startUpdate;
  const start = useCallback(() => mutateStartUpdate(), [mutateStartUpdate]);
  const action: ProviderUpdateAction | undefined = supported
    ? {
        current: currentUpdate,
        starting: startUpdate.isPending,
        startError: startUpdate.error?.message ?? null,
        start,
      }
    : undefined;

  // A refresh runs through the queries so its answer or its failure is what the screen shows.
  // `staleTime: 0` overrides the app default so the request always goes out.
  const refresh = async () => {
    if (!inspection.enabled || !client) return;
    const inspectionAgain = installationQuery(subject, { refresh: true });
    const asked: Promise<unknown>[] = [
      queryClient.fetchQuery({
        queryKey: inspectionAgain.queryKey,
        queryFn: ({ signal }) => inspectionAgain.read(client, { signal }),
        staleTime: 0,
      }),
    ];
    if (updateCheck.enabled) {
      const checkAgain = updateCheckQuery(subject, state, { refresh: true });
      asked.push(
        queryClient.fetchQuery({
          queryKey: checkAgain.queryKey,
          queryFn: ({ signal }) => checkAgain.read(client, { signal }),
          staleTime: 0,
        }),
      );
    }
    await Promise.allSettled(asked);
  };

  return { state, updates, beforeAsking, action, refresh };
}
