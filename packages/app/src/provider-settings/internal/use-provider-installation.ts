import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProviderInstallationUpdate } from "@getpaseo/protocol/messages";
import type {
  ProviderInstallationState,
  ProviderUpdateAction,
  ProviderUpdatesState,
} from "@/components/provider-installation-section";
import { applyProviderUpdateProgress } from "@/components/provider-update-progress";
import { askProviderInstallationAgain } from "@/data/provider-installation";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  asksAboutInstallation,
  installationQuery,
  readInstallation,
  readUpdates,
  updateCheckQuery,
  type InstallationSubject,
} from "./installation-answers";
import type { ProviderEntry } from "./provider-config";

export interface ProviderInstallationRead {
  state: ProviderInstallationState;
  updates: ProviderUpdatesState;
  /** Absent when the host cannot report provider installations. */
  action: ProviderUpdateAction | undefined;
  /** Ask the provider again, skipping the host's caches. */
  refresh: () => void;
  /** A refresh is in flight. The last answers stay on screen until the new ones arrive. */
  refreshing: boolean;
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

  const installationQueryResult = useFetchQuery(installationQuery(subject));
  const state = readInstallation(queryClient, subject, installationQueryResult);
  const updatesQueryResult = useFetchQuery(updateCheckQuery(subject, state));
  const updates = readUpdates(queryClient, subject, state, updatesQueryResult);

  // A refresh runs through the queries so its answer or its failure is what the screen shows.
  // `staleTime: 0` overrides the app default so the request always goes out.
  const refreshInstallation = useMutation({
    mutationFn: () => {
      const { queryKey, queryFn } = installationQuery(subject, { refresh: true });
      return queryClient.fetchQuery({ queryKey, queryFn, staleTime: 0 });
    },
  });
  const refreshUpdates = useMutation({
    mutationFn: () => {
      const { queryKey, queryFn } = updateCheckQuery(subject, state, { refresh: true });
      return queryClient.fetchQuery({ queryKey, queryFn, staleTime: 0 });
    },
  });
  // An update already running is followed even while the provider waits for a secret.
  const observes = supported && entry !== null && Boolean(client);
  // The host owns the update; this view follows it while open and catches up on reopen.
  const [currentUpdate, setCurrentUpdate] = useState<ProviderInstallationUpdate | null>(null);
  useEffect(() => {
    if (!observes || !client) return;
    const subscription = client.observeProviderUpdates(provider);
    // The update this view saw running. Its success arrives as live progress, or as the snapshot
    // a reconnect delivers when the progress was missed; either way the host dropped its cached
    // answers, so read the new version and update state.
    let runningId: string | null = null;
    const follow = (operation: ProviderInstallationUpdate["operation"] | undefined) => {
      if (!operation) return;
      if (operation.status === "running") {
        runningId = operation.id;
        return;
      }
      if (operation.id !== runningId) return;
      runningId = null;
      if (operation.status !== "succeeded") return;
      askProviderInstallationAgain(queryClient, serverId, provider);
    };
    const detach = subscription.subscribe({
      snapshot: (response) => {
        setCurrentUpdate(response.update);
        follow(response.update?.operation);
      },
      update: (message) => {
        if (message.type === "provider.installation.update.cleared") {
          const { operationId } = message.payload;
          setCurrentUpdate((current) => (current?.operation.id === operationId ? null : current));
          return;
        }
        if (message.type !== "provider.installation.update.progress") return;
        setCurrentUpdate((current) => applyProviderUpdateProgress(current, message.payload));
        follow(message.payload.operation);
      },
      error: (failure) => console.warn("Failed to observe provider updates", failure),
    });
    return () => {
      detach();
      void subscription
        .release()
        .catch((failure) => console.warn("Failed to release provider update observation", failure));
    };
  }, [client, observes, provider, queryClient, serverId]);
  const startUpdate = useMutation({
    mutationFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const result = await client.updateProvider(provider);
      if (result.error) throw new Error(result.error);
      return result.update;
    },
    onSuccess: (update) => {
      if (!update) return;
      // Progress for this operation may already have arrived; keep the further-along copy.
      setCurrentUpdate((current) =>
        current?.operation.id === update.operation.id ? current : update,
      );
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

  const { mutate: mutateInstallation } = refreshInstallation;
  const { mutate: mutateUpdates } = refreshUpdates;
  const asks = asksAboutInstallation(subject);
  const installed = updates.status !== "hidden";
  const refresh = useCallback(() => {
    if (!asks) return;
    mutateInstallation();
    if (installed) mutateUpdates();
  }, [asks, installed, mutateInstallation, mutateUpdates]);

  const refreshing = refreshInstallation.isPending || refreshUpdates.isPending;
  return { state, updates, action, refresh, refreshing };
}
