import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  matchMutation,
  matchQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  GetProvidersSnapshotResponseMessage,
  MutableDaemonConfigPatch,
} from "@getpaseo/protocol/messages";
import { isNative } from "@/constants/platform";
import { useToast } from "@/contexts/toast-api-context";
import { readDaemonConfig } from "@/data/daemon-config";
import { askProviderInstallationAgain } from "@/data/provider-installation";
import {
  fetchProvidersSnapshot,
  providersSnapshotQueryKey,
  replaceProvidersSnapshotFetch,
} from "@/data/providers-snapshot";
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
import { createCustomCommandId, newCustomCommandConfig } from "./custom-command";
import type { AddCustomCommand } from "./custom-command-form-model";
import type { AddInstance } from "./instance-form-model";
import { createInstanceId, newInstanceConfig, readRemovalMessage } from "./instance";
import { createProviderSettingsWriter, type ProviderSettingsWriter } from "./instance-settings";
import { useRemoveFromHost } from "./provider-removal";

export type ProviderEntry = NonNullable<ReturnType<typeof useProvidersSnapshot>["entries"]>[number];

type ProviderPatch = NonNullable<MutableDaemonConfigPatch["providers"]>[string];

type NumberedProviderConfig =
  | ReturnType<typeof newInstanceConfig>
  | ReturnType<typeof newCustomCommandConfig>;

interface Toggle {
  providerId: string;
  enabled: boolean;
}

function toggleKey(serverId: string) {
  return ["provider-enabled", serverId];
}

export interface ProviderConfigActions {
  setEnabled: (providerId: string, enabled: boolean) => void;
  /** Config owns the provider, so Remove can delete it. */
  canRemove: (entry: ProviderEntry) => boolean;
  /** Asks first; resolves true once the provider is gone from config. */
  remove: (entry: ProviderEntry, providerLabel: string) => Promise<boolean>;
  /** A provider is being added. Until it lands, every other addition is refused. */
  creating: boolean;
  /** The catalog provider being added. */
  addingProviderId: string | null;
  /**
   * Writes a catalog provider to config and probes it; resolves with its ID once it is listed. A
   * provider the host already holds under that ID is left as it is.
   */
  addFromCatalog: (entry: AcpProviderCatalogItem) => Promise<string | null>;
  /** Adds another instance of a registered provider under an ID no provider holds. */
  addInstance: AddInstance;
  /** Adds a provider that launches a typed command, under an ID no provider holds. */
  addCustomCommand: AddCustomCommand;
}

/**
 * The IDs the host holds now. The host is asked at each creation: a list still loading, or read
 * before another device added a provider, would name a held ID as free, and a config patch merges
 * onto whatever holds it. Rejects when the host cannot say.
 *
 * The config it answers with replaces the cached one, so a provider found here shows as the host
 * holds it even if the app missed the change that added it.
 */
async function readHeldProviderIds(input: {
  client: DaemonClient;
  queryClient: QueryClient;
  serverId: string;
}): Promise<Set<string>> {
  const { client, serverId } = input;
  const [config, { entries }] = await Promise.all([
    readDaemonConfig(input),
    // The app's client receives the list compacted; this is what expands it.
    fetchProvidersSnapshot({ client, serverId, cwd: null }),
  ]);
  return new Set([
    ...Object.keys(config.providers ?? {}),
    ...entries.map((entry) => entry.provider),
  ]);
}

/**
 * What one provider's Enabled switch shows, on its row and on its page: the value being saved, or
 * else the one the host lists.
 *
 * It reads the caches itself so a press renders in the frame that made it, and so a write that just
 * landed is never drawn as the value from before. `useMutationState` and `useQuery` report on a
 * later timer.
 */
export function useEnabledSwitch(
  serverId: string,
  providerId: string,
  listed: boolean,
): { enabled: boolean; saving: boolean } {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => {
      const writes = { mutationKey: toggleKey(serverId) };
      const list = { queryKey: providersSnapshotQueryKey(serverId), exact: true };
      const stopWatchingWrites = queryClient.getMutationCache().subscribe(({ mutation }) => {
        if (mutation && matchMutation(writes, mutation)) onChange();
      });
      const stopWatchingList = queryClient.getQueryCache().subscribe(({ query }) => {
        if (matchQuery(list, query)) onChange();
      });
      return () => {
        stopWatchingWrites();
        stopWatchingList();
      };
    },
    [queryClient, serverId],
  );
  const readSaving = () =>
    queryClient
      .getMutationCache()
      .findAll({ mutationKey: toggleKey(serverId), status: "pending" })
      .map((mutation) => mutation.state.variables as Toggle)
      .find((toggle) => toggle.providerId === providerId);
  const read = () => {
    const saving = readSaving();
    if (saving) return saving.enabled ? "saving-on" : "saving-off";
    const snapshot = queryClient.getQueryData<GetProvidersSnapshotResponseMessage["payload"]>(
      providersSnapshotQueryKey(serverId),
    );
    const entry = snapshot?.entries.find((candidate) => candidate.provider === providerId);
    return (entry?.enabled ?? listed) ? "on" : "off";
  };
  const shown = useSyncExternalStore(subscribe, read, read);
  return { enabled: shown.endsWith("on"), saving: shown.startsWith("saving") };
}

/** Says why a write failed. React Native's Alert does nothing in a browser. */
function useReportFailure() {
  const toast = useToast();
  return useCallback(
    (title: string, error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (isNative) Alert.alert(title, message);
      else toast.error(message);
    },
    [toast],
  );
}

/** Writes a provider's Enabled flag, adds providers and removes config-owned ones. */
export function useProviderConfigActions(serverId: string): ProviderConfigActions {
  const { t } = useTranslation();
  const toast = useToast();
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { refresh } = useProvidersSnapshot(serverId);
  const removeFromHost = useRemoveFromHost(serverId);
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const supportsProviderRemoval = useHostFeature(serverId, "providerRemoval");
  const reportFailure = useReportFailure();
  const removingRef = useRef<string | null>(null);
  const [adding, setAdding] = useState<{ catalogId: string | null } | null>(null);
  const addingRef = useRef(false);

  const { mutate: toggle } = useMutation({
    // A row and the page beside it each hold these actions; `useEnabledSwitch` reads this key.
    mutationKey: toggleKey(serverId),
    // The host may be on this machine or the local network while the browser reports offline.
    networkMode: "always",
    mutationFn: async ({ providerId, enabled }: Toggle) => {
      if (!client || !(await patchConfig({ providers: { [providerId]: { enabled } } }))) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      // Read the host's list before letting go of the pressed value, so the switch does not turn
      // back while the host's push is on its way. The flag is saved either way.
      await replaceProvidersSnapshotFetch({ client, queryClient, serverId, cwd: null }).catch(
        () => {},
      );
    },
    onError: (error) => reportFailure(t("settings.providers.updateErrorTitle"), error),
  });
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
        reportFailure(t("settings.providers.remove.errorTitle"), error);
        return false;
      } finally {
        removingRef.current = null;
      }
    },
    [removeFromHost, reportFailure, t],
  );

  // One addition at a time, from before its ID is chosen until it is listed.
  const add = useCallback(
    async (catalogId: string | null, write: () => Promise<string>) => {
      if (addingRef.current) return null;
      addingRef.current = true;
      setAdding({ catalogId });
      try {
        const providerId = await write();
        await refresh([providerId]);
        return providerId;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return null;
      } finally {
        addingRef.current = false;
        setAdding(null);
      }
    },
    [refresh, toast],
  );

  const readHeld = useCallback(async () => {
    if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
    return readHeldProviderIds({ client, queryClient, serverId });
  }, [client, queryClient, serverId, t]);

  const addFromCatalog = useCallback(
    (entry: AcpProviderCatalogItem) =>
      add(entry.id, async () => {
        const held = await readHeld();
        // Another device may have added it since the registry was drawn; its entry stays.
        if (!held.has(entry.id)) {
          await patchConfig(
            buildAcpProviderConfigPatch(entry, (feature) =>
              selectHostFeature(useSessionStore.getState(), serverId, feature),
            ),
          );
        }
        return entry.id;
      }),
    [add, patchConfig, readHeld, serverId],
  );

  // A provider the user names takes the first ID of its kind that the host does not hold.
  const addNumbered = useCallback(
    (createId: (held: ReadonlySet<string>) => string, entry: NumberedProviderConfig) =>
      add(null, async () => {
        const providerId = createId(await readHeld());
        await patchConfig({ providers: { [providerId]: entry } });
        return providerId;
      }),
    [add, patchConfig, readHeld],
  );

  const addInstance = useCallback<AddInstance>(
    (instance) =>
      addNumbered(
        (held) => createInstanceId(instance.baseId, instance.name, held),
        newInstanceConfig(instance),
      ),
    [addNumbered],
  );

  const addCustomCommand = useCallback<AddCustomCommand>(
    (provider) =>
      addNumbered(
        (held) => createCustomCommandId(provider.name, held),
        newCustomCommandConfig(provider),
      ),
    [addNumbered],
  );

  return {
    setEnabled,
    canRemove,
    remove,
    creating: adding !== null,
    addingProviderId: adding?.catalogId ?? null,
    addFromCatalog,
    addInstance,
    addCustomCommand,
  };
}

/**
 * Writes fields of one provider's config entry; a field left out keeps its value. Rejects when there
 * is no host to write to.
 */
function useProviderPatch(serverId: string, providerId: string) {
  const { t } = useTranslation();
  const { patchConfig } = useDaemonConfig(serverId);
  return useCallback(
    async (patch: ProviderPatch) => {
      const saved = await patchConfig({ providers: { [providerId]: patch } });
      // Nothing was written without a connection to the host.
      if (!saved) throw new Error(t("workspace.terminal.hostDisconnected"));
    },
    [patchConfig, providerId, t],
  );
}

/** Writes what a provider is called and how it is described to agents. */
export function useProviderNaming(
  serverId: string,
  providerId: string,
): (naming: { label?: string; description?: string }) => Promise<void> {
  return useProviderPatch(serverId, providerId);
}

/** Replaces the command a provider launches. */
export function useProviderCommandWriter(
  serverId: string,
  providerId: string,
): (command: string[]) => Promise<void> {
  const queryClient = useQueryClient();
  const patch = useProviderPatch(serverId, providerId);
  return useCallback(
    async (command: string[]) => {
      await patch({ command });
      // Another program may run now, and no published setting shows it.
      askProviderInstallationAgain(queryClient, serverId, providerId);
    },
    [patch, providerId, queryClient, serverId],
  );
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
