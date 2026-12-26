import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProviderInstallationUpdate } from "@getpaseo/protocol/messages";
import type {
  ProviderInstallationState,
  ProviderUpdateAction,
  ProviderUpdatesState,
} from "@/components/provider-installation-section";
import { hostQueryOptions, useHostQuery } from "@/data/host-query";
import {
  askProviderInstallationAgain,
  installationQueryKey,
  updateCheckQueryKey,
} from "@/data/provider-installation";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeStore } from "@/runtime/host-runtime";
import {
  installationQuery,
  readBeforeAsking,
  readInstallation,
  readUpdates,
  updateCheckQuery,
  type InstallationSubject,
} from "./installation-answers";
import type { ProviderEntry } from "./provider-config";
import { subscribeProviderUpdates } from "./provider-update-observation";

// Tracks the latest succeeded update operation reconciled with each QueryClient's cache so
// reopening Settings after an update finishes while unmounted still invalidates stale reads once,
// without comparing skewed client/daemon clocks or double-invalidating row + detail.
const reconciledUpdatesByClient = new WeakMap<QueryClient, Map<string, string>>();

function hasSettledInstallation(
  queryClient: QueryClient,
  serverId: string,
  provider: string,
): boolean {
  for (const queryKey of [
    installationQueryKey(serverId, provider),
    updateCheckQueryKey(serverId, provider),
  ]) {
    const queries = queryClient.getQueryCache().findAll({ queryKey });
    if (queries.some(({ state }) => state.dataUpdatedAt > 0 || state.errorUpdatedAt > 0)) {
      return true;
    }
  }
  return false;
}

function reconcileSucceededUpdate(
  queryClient: QueryClient,
  serverId: string,
  provider: string,
  operationId: string,
  { force }: { force: boolean },
): void {
  let byProvider = reconciledUpdatesByClient.get(queryClient);
  if (!byProvider) {
    byProvider = new Map<string, string>();
    reconciledUpdatesByClient.set(queryClient, byProvider);
  }
  const key = JSON.stringify([serverId, provider]);
  if (byProvider.get(key) === operationId) return;
  byProvider.set(key, operationId);
  if (!force && !hasSettledInstallation(queryClient, serverId, provider)) return;
  void askProviderInstallationAgain(queryClient, serverId, provider);
}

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
  const runtime = useHostRuntimeStore();
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const subject: InstallationSubject = {
    serverId,
    provider,
    entry,
    supported,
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
  // The host owns the update; this view follows it while open and catches up on reopen.
  const [currentUpdate, setCurrentUpdate] = useState<ProviderInstallationUpdate | null>(null);
  useEffect(() => {
    if (!observes || !client) return;
    // Reconcile a succeeded update once per operation ID: either when a running update finishes
    // live, or on the first snapshot after reopening Settings when it finished while unmounted.
    let runningId: string | null = null;
    const follow = (operation: ProviderInstallationUpdate["operation"] | undefined) => {
      if (!operation) return;
      if (operation.status === "running") {
        runningId = operation.id;
        return;
      }
      const wasRunning = operation.id === runningId;
      if (wasRunning) runningId = null;
      if (operation.status !== "succeeded") return;
      reconcileSucceededUpdate(queryClient, serverId, provider, operation.id, {
        force: wasRunning,
      });
    };
    return subscribeProviderUpdates(client, provider, {
      onState: (update) => {
        setCurrentUpdate(update);
        follow(update?.operation);
      },
      onError: (failure) => console.warn("Failed to observe provider updates", failure),
    });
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

  // A refresh runs through the queries so its answer or its failure is what the screen shows.
  // `staleTime: 0` overrides `"untilInvalidated"` so the request always goes out.
  const refresh = async () => {
    if (!inspection.enabled) return;
    const inspectionAgain = installationQuery(subject, { refresh: true });
    const asked: Promise<unknown>[] = [
      queryClient.fetchQuery({
        ...hostQueryOptions(inspectionAgain, runtime),
        staleTime: 0,
      }),
    ];
    if (updateCheck.enabled) {
      const updatesAgain = updateCheckQuery(subject, state, { refresh: true });
      asked.push(
        queryClient.fetchQuery({
          ...hostQueryOptions(updatesAgain, runtime),
          staleTime: 0,
        }),
      );
    }
    await Promise.allSettled(asked);
  };

  return { state, updates, beforeAsking, action, refresh };
}
