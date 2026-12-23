import { useCallback, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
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
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { selectHostFeature, useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { createInstanceId, newInstanceConfig, readRemovalCopy, type NewInstance } from "./instance";
import { createProviderSettingsWriter, type ProviderSettingsWriter } from "./instance-settings";

export type ProviderEntry = NonNullable<ReturnType<typeof useProvidersSnapshot>["entries"]>[number];

export interface ProviderConfigActions {
  /** The provider whose Enabled switch is being saved. */
  togglingProviderId: string | null;
  setEnabled: (providerId: string, enabled: boolean) => void;
  /** Config owns the provider, so Remove can delete it. */
  canRemove: (entry: ProviderEntry) => boolean;
  /**
   * The provider being removed, as it was when the user confirmed. It stays set once the removal
   * succeeds, because whatever shows the provider closes next and keeps showing it until then, and
   * ends when the host lists the provider again, as when the user adds it back.
   */
  removing: ProviderEntry | null;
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
  const supportsProviderRemoval = useHostFeature(serverId, "providerRemoval");
  const [togglingProviderId, setTogglingProviderId] = useState<string | null>(null);
  const [removal, setRemoval] = useState<{ entry: ProviderEntry; done: boolean } | null>(null);
  const removingRef = useRef<string | null>(null);
  const [addingProviderId, setAddingProviderId] = useState<string | null>(null);
  const addingRef = useRef<string | null>(null);

  const setEnabled = useCallback(
    (providerId: string, enabled: boolean) => {
      setTogglingProviderId(providerId);
      void patchConfig({ providers: { [providerId]: { enabled } } })
        .catch((error: unknown) => {
          Alert.alert(
            t("settings.providers.updateErrorTitle"),
            error instanceof Error ? error.message : String(error),
          );
        })
        .finally(() => {
          setTogglingProviderId((current) => (current === providerId ? null : current));
        });
    },
    [patchConfig, t],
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

  const remove = useCallback(
    async (entry: ProviderEntry, providerLabel: string) => {
      if (removingRef.current) return false;
      removingRef.current = entry.provider;
      try {
        const copy = readRemovalCopy(entry, config?.providers?.[entry.provider]);
        const confirmed = await confirmDialog({
          title: t("settings.providers.remove.confirmTitle", { name: providerLabel }),
          message: copy.keepsCustom
            ? [t(copy.message), t("settings.providers.instance.kept")].join(" ")
            : t(copy.message),
          confirmLabel: t("settings.providers.remove.confirm"),
          destructive: true,
        });
        if (!confirmed) return false;
        setRemoval({ entry, done: false });
        await patchConfig({ removeProviders: [entry.provider] });
        setRemoval({ entry, done: true });
        return true;
      } catch (error) {
        setRemoval(null);
        Alert.alert(
          t("settings.providers.remove.errorTitle"),
          error instanceof Error ? error.message : String(error),
        );
        return false;
      } finally {
        removingRef.current = null;
      }
    },
    [config, patchConfig, t],
  );

  // A sheet outlives each opening, so a finished removal ends here rather than with the sheet.
  if (removal?.done && entries?.some((entry) => entry.provider === removal.entry.provider)) {
    setRemoval(null);
  }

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
    togglingProviderId,
    setEnabled,
    canRemove,
    removing: removal?.entry ?? null,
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
