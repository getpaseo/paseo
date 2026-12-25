import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProviderInstallationUpdate } from "@getpaseo/protocol/messages";
import type { ProviderInstanceSettingsSnapshot } from "@getpaseo/protocol/provider-config";
import {
  providerInstallationQueryKey,
  providerUpdatesQueryKey,
} from "@/data/provider-installation";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import type {
  ProviderInstallationState,
  ProviderUpdateAction,
  ProviderUpdatesState,
} from "./provider-installation-section";
import { applyProviderUpdateProgress } from "./provider-update-progress";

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

/** What the host said about an installation, once it has answered. */
type InstallationAnswer = Extract<ProviderInstallationState, { status: "ready" | "error" }>;
type UpdatesAnswer = Extract<ProviderUpdatesState, { status: "ready" | "error" }>;

function isSuccessfulInspection(answer: InstallationAnswer): boolean {
  return answer.status === "ready" && answer.installation?.inspection?.status !== "error";
}

function isSuccessfulUpdateCheck(answer: UpdatesAnswer): boolean {
  if (answer.status === "error") return false;
  const status = answer.updateCheck?.status;
  return status !== "error" && status !== "unknown";
}

/**
 * The answer to show while the host may be being asked again: the one that arrived, else the one
 * already on screen if `holds` it, else none.
 */
function useAnswerOnScreen<Answer>(
  arrived: Answer | null,
  holds: (onScreen: Answer) => boolean,
): Answer | null {
  const [onScreen, setOnScreen] = useState(arrived);
  const next = arrived ?? (onScreen && holds(onScreen) ? onScreen : null);
  if (next !== onScreen) setOnScreen(next);
  return next;
}

/**
 * Reads a provider's installation from hosts that advertise `providerInstallation`. The update
 * check is a separate request that starts once the provider reports itself installed, so the
 * installed version never waits on it.
 *
 * An answer belongs to the saved settings it was read for, so the host is asked again when they
 * change. Until it replies, a successful read stays as it was and nothing on screen moves; a failed
 * one is dropped at once.
 */
export function useProviderInstallation(input: {
  serverId: string;
  provider: string;
  visible: boolean;
  /** The provider's saved settings as the host publishes them, when it has any. */
  settings: ProviderInstanceSettingsSnapshot | undefined;
}): ProviderInstallationRead {
  const { serverId, provider, visible, settings } = input;
  const supported = useHostFeature(serverId, "providerInstallation");
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const enabled = supported && visible && Boolean(client);
  const savedSettings = settings ? JSON.stringify([settings.values, settings.secretStatus]) : null;
  const installationKey = [
    ...providerInstallationQueryKey(serverId, provider),
    savedSettings,
  ] as const;
  const updatesKey = [...providerUpdatesQueryKey(serverId, provider), savedSettings] as const;

  const inspect = useCallback(
    async (refresh: boolean) => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const result = await client.inspectProviderInstallation(provider, { refresh });
      if (result.error) throw new Error(result.error);
      return result.installation;
    },
    [client, provider, t],
  );
  const checkForUpdates = useCallback(
    async (refresh: boolean) => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const result = await client.checkProviderUpdates(provider, { refresh });
      if (result.error) throw new Error(result.error);
      return result.updateCheck;
    },
    [client, provider, t],
  );

  // The host caches both answers, so reading on every open is cheap.
  const installationQuery = useFetchQuery({
    queryKey: installationKey,
    queryFn: () => inspect(false),
    enabled,
    dataShape: "value",
    staleTimeMs: 0,
  });
  const arrivedInstallation = useMemo<InstallationAnswer | null>(() => {
    if (installationQuery.isPending) return null;
    if (installationQuery.error) {
      return { status: "error", message: installationQuery.error.message };
    }
    return { status: "ready", installation: installationQuery.data ?? null };
  }, [installationQuery.data, installationQuery.error, installationQuery.isPending]);
  const installation = useAnswerOnScreen(arrivedInstallation, isSuccessfulInspection);
  const installed =
    installation?.status === "ready" &&
    installation.installation?.inspection?.status === "installed";
  const updatesQuery = useFetchQuery({
    queryKey: updatesKey,
    queryFn: () => checkForUpdates(false),
    enabled: enabled && installed,
    dataShape: "value",
    staleTimeMs: 0,
  });

  const arrivedUpdates = useMemo<UpdatesAnswer | null>(() => {
    if (updatesQuery.isPending) return null;
    if (updatesQuery.error) return { status: "error", message: updatesQuery.error.message };
    return { status: "ready", updateCheck: updatesQuery.data ?? null };
  }, [updatesQuery.data, updatesQuery.error, updatesQuery.isPending]);
  // Without an installed program no update check is on screen, so there is none to keep.
  const updateCheck = useAnswerOnScreen(
    arrivedUpdates,
    (previous) => installed && isSuccessfulUpdateCheck(previous),
  );

  // Only the answer on screen outlives its settings. Cached ones are dropped, so settings that
  // come back are asked about again.
  useEffect(() => {
    if (savedSettings === null) return;
    queryClient.removeQueries({
      queryKey: providerInstallationQueryKey(serverId, provider),
      type: "inactive",
    });
    queryClient.removeQueries({
      queryKey: providerUpdatesQueryKey(serverId, provider),
      type: "inactive",
    });
  }, [provider, queryClient, savedSettings, serverId]);

  // A refresh runs through the queries so its answer or its failure is what the screen shows.
  // `staleTime: 0` overrides the app default so the request always goes out.
  const refreshInstallation = useMutation({
    mutationFn: () =>
      queryClient.fetchQuery({
        queryKey: installationKey,
        queryFn: () => inspect(true),
        staleTime: 0,
      }),
  });
  const refreshUpdates = useMutation({
    mutationFn: () =>
      queryClient.fetchQuery({
        queryKey: updatesKey,
        queryFn: () => checkForUpdates(true),
        staleTime: 0,
      }),
  });
  // The host owns the update; this view follows it while open and catches up on reopen.
  const [currentUpdate, setCurrentUpdate] = useState<ProviderInstallationUpdate | null>(null);
  useEffect(() => {
    if (!enabled || !client) return;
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
      void queryClient.invalidateQueries({
        queryKey: providerInstallationQueryKey(serverId, provider),
      });
      void queryClient.invalidateQueries({
        queryKey: providerUpdatesQueryKey(serverId, provider),
      });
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
  }, [client, enabled, provider, queryClient, serverId]);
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
  const refresh = useCallback(() => {
    if (!supported || !client) return;
    mutateInstallation();
    if (installed) mutateUpdates();
  }, [client, installed, mutateInstallation, mutateUpdates, supported]);

  let state: ProviderInstallationState;
  if (!supported) state = { status: "unsupported" };
  else state = installation ?? { status: "loading" };

  let updates: ProviderUpdatesState;
  if (!supported || !installed) updates = { status: "hidden" };
  else updates = updateCheck ?? { status: "loading" };

  const refreshing = refreshInstallation.isPending || refreshUpdates.isPending;
  return { state, updates, action, refresh, refreshing };
}
