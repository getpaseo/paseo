// Where an edit to a provider's declared settings goes, and which secret it still needs.
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import {
  missingRequiredSecretFields,
  publicProviderSettings,
  type DirectoryFieldValue,
  type ProviderConfigField,
  type ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { MutationObserver, type QueryClient } from "@tanstack/react-query";
import type { GetProvidersSnapshotResponseMessage } from "@getpaseo/protocol/messages";
import { askProviderInstallationAgain } from "@/data/provider-installation";
import {
  providersSnapshotQueryKey,
  replaceProvidersSnapshotFetch,
} from "@/data/providers-snapshot";
import { createProviderEntryWriter, type ProviderWriteHost } from "./provider-entry-write";

export type SettingValue = string | boolean | DirectoryFieldValue;

/** Match the host snapshot's public values while reading the latest accepted config. */
export function readSettingValues(
  fields: ProviderInstanceSettingsSnapshot["fields"],
  config: MutableDaemonConfig,
  provider: string,
) {
  return publicProviderSettings(fields, config.providers?.[provider]?.instanceSettings ?? {});
}

/** A value on its way to the host. */
export interface SettingWrite {
  key: string;
  value: SettingValue | undefined;
}

/** Names the writes to one provider's declared settings. */
export function settingWritesKey(serverId: string, providerId: string) {
  return ["provider-settings", serverId, providerId] as const;
}

/** The writes still on their way to the host, oldest first, whichever form started them. */
export function pendingSettingWrites(
  queryClient: QueryClient,
  serverId: string,
  providerId: string,
): SettingWrite[] {
  return queryClient
    .getMutationCache()
    .findAll({ mutationKey: settingWritesKey(serverId, providerId), status: "pending" })
    .flatMap((mutation) => mutation.state.variables as SettingWrite[]);
}

/** A secret on its way to the host. Only whether it stores or clears one; never the value. */
export interface SecretWrite {
  key: string;
  stored: boolean;
}

/** Names the writes to one provider's secrets. */
export function secretWritesKey(serverId: string, providerId: string) {
  return ["provider-secrets", serverId, providerId] as const;
}

/** Which secrets will be stored once the writes still on their way to the host land. */
export function pendingSecretStatus(
  queryClient: QueryClient,
  serverId: string,
  providerId: string,
  secretStatus: Record<string, boolean>,
): Record<string, boolean> {
  const shown = { ...secretStatus };
  const writes = queryClient
    .getMutationCache()
    .findAll({ mutationKey: secretWritesKey(serverId, providerId), status: "pending" });
  for (const write of writes) {
    const entries = write.state.variables as SecretWrite[];
    for (const { key, stored } of entries) {
      shown[key] = stored;
    }
  }
  return shown;
}

/** The provider's settings in the last snapshot the host sent, which a render may still trail. */
export function cachedInstanceSettings(
  queryClient: QueryClient,
  serverId: string,
  providerId: string,
): ProviderInstanceSettingsSnapshot | undefined {
  const snapshot = queryClient.getQueryData<GetProvidersSnapshotResponseMessage["payload"]>(
    providersSnapshotQueryKey(serverId),
  );
  return snapshot?.entries.find((candidate) => candidate.provider === providerId)?.instanceSettings;
}

/**
 * The values with every pick still under way applied, oldest first, so a control shows a pick before
 * the host answers and goes back if the host refuses. Typed values are left out: their input already
 * shows them, and keeps them when the write fails.
 */
export function applyPendingPicks(
  fields: ProviderInstanceSettingsSnapshot["fields"],
  values: Record<string, unknown>,
  writes: readonly SettingWrite[],
): Record<string, unknown> {
  const shown = { ...values };
  for (const { key, value } of writes) {
    const field = fields.find((candidate) => candidate.key === key);
    if (!field || !isPick(field, value)) continue;
    if (value === undefined) delete shown[key];
    else shown[key] = value;
  }
  return shown;
}

function isPick(field: ProviderConfigField, value: SettingValue | undefined): boolean {
  if (field.type === "select" || field.type === "toggle") return true;
  if (field.type !== "directory") return false;
  return typeof value !== "object" || value.mode !== "custom";
}

/** The label of a required secret the instance still needs, or null. */
export function readMissingSecret(
  settings: ProviderInstanceSettingsSnapshot | undefined,
): string | null {
  if (!settings) return null;
  const { fields, values, secretStatus } = settings;
  const [missing] = missingRequiredSecretFields(
    fields,
    values,
    (key) => Object.hasOwn(secretStatus, key) && secretStatus[key] === true,
  );
  return missing?.label ?? null;
}

export interface ProviderSettingsWriter {
  /** `undefined` unsets a field, so its default applies again. Sent in one config patch. */
  saveValues: (updates: Record<string, SettingValue | undefined>) => Promise<void>;
  /** `null` clears a secret. Secrets go to the host's secret store, never to config.json. */
  saveSecrets: (updates: Record<string, string | null>) => Promise<void>;
  /** Whether a value for this field is still on its way to the host. */
  isSaving: (key: string) => boolean;
}

export interface ProviderSettingsWriterDeps extends ProviderWriteHost {
  client: Pick<
    DaemonClient,
    "patchDaemonConfig" | "setProviderInstanceSecrets" | "getProvidersSnapshot"
  > | null;
}

export function createProviderSettingsWriter({
  serverId,
  providerId,
  queryClient,
  client,
  unavailableMessage,
}: ProviderSettingsWriterDeps): ProviderSettingsWriter {
  // The host replaces `instanceSettings` whole, so a write sends every stored value.
  const writeValues = createProviderEntryWriter<SettingWrite[]>(
    { serverId, providerId, queryClient, client, unavailableMessage },
    {
      kind: "provider-settings",
      mutationKey: settingWritesKey(serverId, providerId),
      buildPatch: (stored, changes) => {
        const next = { ...stored?.instanceSettings };
        for (const { key, value } of changes) {
          if (value === undefined) delete next[key];
          else next[key] = value;
        }
        return { instanceSettings: next };
      },
    },
  );
  const isStored = (key: string) =>
    cachedInstanceSettings(queryClient, serverId, providerId)?.secretStatus[key] === true;
  const sendSecrets = async (updates: Record<string, string | null>, replaced: boolean) => {
    if (!client) throw new Error(unavailableMessage);
    const { error } = await client.setProviderInstanceSecrets(providerId, updates);
    if (error) throw new Error(error);
    // The answer does not update the snapshot, which is the only record of whether a secret is
    // stored. Resolve once it has been read again, so the field never reads "Not set" meanwhile.
    // The secret is saved either way: a failed read is repaired by the host's next push.
    await replaceProvidersSnapshotFetch({ client, queryClient, serverId, cwd: null }).catch(
      () => {},
    );
    // A replaced secret publishes the same settings as before, so nothing else would ask again.
    if (replaced) askProviderInstallationAgain(queryClient, serverId, providerId);
  };
  return {
    saveValues: (updates) => {
      const changes = Object.entries(updates).map(([key, value]) => ({ key, value }));
      if (changes.length === 0) return Promise.resolve();
      return writeValues(changes);
    },
    isSaving(key) {
      return pendingSettingWrites(queryClient, serverId, providerId).some(
        (write) => write.key === key,
      );
    },
    saveSecrets(updates) {
      const entries = Object.entries(updates);
      if (entries.length === 0) return Promise.resolve();
      // Read before the write, because the host's push can arrive ahead of its answer.
      const replaced = entries.some(([key, value]) => value !== null && isStored(key));
      const write = new MutationObserver<void, Error, SecretWrite[]>(queryClient, {
        mutationKey: secretWritesKey(serverId, providerId),
        // As for the other writes: the host may be reachable while the browser reports offline.
        networkMode: "always",
        // The values stay out of the variables, which every reader of the cache can see.
        mutationFn: () => sendSecrets(updates, replaced),
        gcTime: 0,
      });
      // Until the observer lets go, the cache keeps a settled write, and the values with it.
      const markers = entries.map(([key, value]) => ({ key, stored: value !== null }));
      return write.mutate(markers).finally(() => write.reset());
    },
  };
}
