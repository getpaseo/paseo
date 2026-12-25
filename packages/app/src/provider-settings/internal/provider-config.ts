import { useCallback, useMemo, useRef, useState } from "react";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { useToast } from "@/contexts/toast-api-context";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import {
  buildAcpProviderConfigPatch,
  getAcpProviderCatalog,
  type AcpProviderCatalogItem,
} from "@/hooks/use-acp-provider-catalog";
import { dropProvidersSnapshotEntry } from "@/data/providers-snapshot";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { selectHostFeature, useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  createInstanceId,
  newInstanceConfig,
  readRemovalMessage,
  type NewInstance,
} from "./instance";
import { createProviderSettingsWriter, type ProviderSettingsWriter } from "./instance-settings";
import { providerRemovalKey } from "./provider-removal";

export type ProviderEntry = NonNullable<ReturnType<typeof useProvidersSnapshot>["entries"]>[number];

interface Toggle {
  providerId: string;
  enabled: boolean;
}

export interface ProviderConfigActions {
  /** The provider's Enabled switch is being saved, from its row or its page. */
  isToggling: (providerId: string) => boolean;
  setEnabled: (providerId: string, enabled: boolean) => void;
  /** Config owns the provider, so Remove can delete it. */
  canRemove: (entry: ProviderEntry) => boolean;
  /** Asks first; resolves true once the provider is gone from config. */
  remove: (entry: ProviderEntry, providerLabel: string) => Promise<boolean>;
  /** The catalog provider being written to config. */
  addingProviderId: string | null;
  /** Writes a catalog provider to config and probes it; resolves true once it is listed. */
  addFromCatalog: (entry: AcpProviderCatalogItem) => Promise<boolean>;
  /** Adds another instance of a registered provider under an ID no provider holds. */
  addInstance: (instance: NewInstance) => { providerId: string; added: Promise<boolean> };
}

/** Writes a provider's Enabled flag, adds catalog providers and removes config-owned ones. */
export function useProviderConfigActions(serverId: string): ProviderConfigActions {
  const { t } = useTranslation();
  const toast = useToast();
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { entries, refresh } = useProvidersSnapshot(serverId);
  const queryClient = useQueryClient();
  const supportsProviderRemoval = useHostFeature(serverId, "providerRemoval");
  const removingRef = useRef<string | null>(null);
  const [addingProviderId, setAddingProviderId] = useState<string | null>(null);
  const addingRef = useRef<string | null>(null);

  // A row and the page beside it each hold these actions, so they read a write from its mutation.
  const toggleKey = ["provider-enabled", serverId];
  const { mutate: toggle } = useMutation({
    mutationKey: toggleKey,
    // The host may be on this machine or the local network while the browser reports offline.
    networkMode: "always",
    mutationFn: ({ providerId, enabled }: Toggle) =>
      patchConfig({ providers: { [providerId]: { enabled } } }),
    onError: (error) => Alert.alert(t("settings.providers.updateErrorTitle"), error.message),
  });
  const togglingIds = useMutationState({
    filters: { mutationKey: toggleKey, status: "pending" },
    select: (mutation) => (mutation.state.variables as Toggle).providerId,
  });
  const isToggling = useCallback(
    (providerId: string) => togglingIds.includes(providerId),
    [togglingIds],
  );
  const setEnabled = useCallback(
    (providerId: string, enabled: boolean) => toggle({ providerId, enabled }),
    [toggle],
  );

  // Config owns derived providers and the opt-in bundled catalog providers.
  const canRemove = useCallback(
    (entry: ProviderEntry) => {
      const providerConfig = config?.providers?.[entry.provider];
      if (!supportsProviderRemoval || entry.source !== "custom" || !providerConfig) return false;
      return Boolean(
        providerConfig.extends ||
        getAcpProviderCatalog().some(
          (catalogEntry) => catalogEntry.id === entry.provider && catalogEntry.bundledProvider,
        ),
      );
    },
    [config, supportsProviderRemoval],
  );

  const { mutateAsync: removeFromHost } = useMutation({
    mutationKey: providerRemovalKey(serverId),
    networkMode: "always",
    mutationFn: async (entry: ProviderEntry) => {
      const saved = await patchConfig({ removeProviders: [entry.provider] });
      if (!saved) throw new Error(t("workspace.terminal.hostDisconnected"));
      // The host can answer before it has told the list.
      dropProvidersSnapshotEntry({ queryClient, serverId, providerId: entry.provider });
    },
  });

  const remove = useCallback(
    async (entry: ProviderEntry, providerLabel: string) => {
      if (removingRef.current) return false;
      removingRef.current = entry.provider;
      try {
        const confirmed = await confirmDialog({
          title: t("settings.providers.remove.confirmTitle", { name: providerLabel }),
          message: t(readRemovalMessage(entry)),
          confirmLabel: t("settings.providers.remove.confirm"),
          destructive: true,
        });
        if (!confirmed) return false;
        await removeFromHost(entry);
        return true;
      } catch (error) {
        Alert.alert(
          t("settings.providers.remove.errorTitle"),
          error instanceof Error ? error.message : String(error),
        );
        return false;
      } finally {
        removingRef.current = null;
      }
    },
    [removeFromHost, t],
  );

  const add = useCallback(
    async (providerId: string, buildPatch: () => MutableDaemonConfigPatch) => {
      if (addingRef.current) return false;
      addingRef.current = providerId;
      setAddingProviderId(providerId);
      try {
        await patchConfig(buildPatch());
        await refresh([providerId]);
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        if (addingRef.current === providerId) addingRef.current = null;
        setAddingProviderId((current) => (current === providerId ? null : current));
      }
    },
    [patchConfig, refresh, toast],
  );

  const addFromCatalog = useCallback(
    (entry: AcpProviderCatalogItem) =>
      add(entry.id, () =>
        buildAcpProviderConfigPatch(entry, (feature) =>
          selectHostFeature(useSessionStore.getState(), serverId, feature),
        ),
      ),
    [add, serverId],
  );

  const addInstance = useCallback(
    (instance: NewInstance) => {
      const taken = new Set([
        ...(entries ?? []).map((entry) => entry.provider),
        ...Object.keys(config?.providers ?? {}),
      ]);
      const providerId = createInstanceId(instance.baseId, instance.name, taken);
      const added = add(providerId, () => ({
        providers: { [providerId]: newInstanceConfig(instance) },
      }));
      return { providerId, added };
    },
    [add, config, entries],
  );

  return {
    isToggling,
    setEnabled,
    canRemove,
    remove,
    addingProviderId,
    addFromCatalog,
    addInstance,
  };
}

/** Writes one instance's declared settings: values to config, secrets to the host's secret store. */
export function useProviderSettingsWriter(
  serverId: string,
  providerId: string,
): ProviderSettingsWriter {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  return useMemo(
    () =>
      createProviderSettingsWriter({
        serverId,
        providerId,
        queryClient,
        client,
        unavailableMessage: t("workspace.terminal.hostDisconnected"),
      }),
    [client, providerId, queryClient, serverId, t],
  );
}
