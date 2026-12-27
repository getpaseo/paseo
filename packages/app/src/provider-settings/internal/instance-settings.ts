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
import { askHostUsageAgain } from "@/data/host-usage";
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

/** Applies setting updates onto a baseline object. `undefined` removes the key. */
export function applySettingWrites<V = unknown>(
  base: Readonly<Record<string, V>>,
  updates: readonly SettingWrite[],
): Record<string, V | SettingValue> {
  const next: Record<string, V | SettingValue> = { ...base };
  for (const { key, value } of updates) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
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
    .flatMap((mutation) => mutation.state.variables as readonly SettingWrite[]);
}

/** A secret update submitted to the host's secret store. `null` clears the secret. */
export interface SecretUpdate {
  key: string;
  value: string | null;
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
  const mutations = queryClient
    .getMutationCache()
    .findAll({ mutationKey: secretWritesKey(serverId, providerId), status: "pending" });
  for (const mutation of mutations) {
    for (const { key, stored } of mutation.state.variables as readonly SecretWrite[]) {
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
  /** Writes non-secret updates in one config patch. `undefined` unsets a field. */
  saveValues: (updates: readonly SettingWrite[]) => Promise<void>;
  /** Writes secret updates to the host's secret store, never config.json. `null` clears one. */
  saveSecrets: (updates: readonly SecretUpdate[]) => Promise<void>;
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
  const writeValues = createProviderEntryWriter<readonly SettingWrite[]>(
    { serverId, providerId, queryClient, client, unavailableMessage },
    {
      kind: "provider-settings",
      mutationKey: settingWritesKey(serverId, providerId),
      buildPatch: (stored, updates) => ({
        instanceSettings: applySettingWrites(stored?.instanceSettings ?? {}, updates),
      }),
    },
  );
  const isStored = (key: string) =>
    cachedInstanceSettings(queryClient, serverId, providerId)?.secretStatus[key] === true;
  const sendSecrets = async (updates: readonly SecretUpdate[], shouldInvalidate: boolean) => {
    if (!client) throw new Error(unavailableMessage);
    const payload = Object.fromEntries(updates.map(({ key, value }) => [key, value]));
    const { error } = await client.setProviderInstanceSecrets(providerId, payload);
    if (error) throw new Error(error);
    // The answer does not update the snapshot, which is the only record of whether a secret is
    // stored. Resolve once it has been read again, so the field never reads "Not set" meanwhile.
    // The secret is saved either way: a failed read is repaired by the host's next push.
    await replaceProvidersSnapshotFetch({ client, queryClient, serverId, cwd: null }).catch(
      () => {},
    );
    // A replaced or cleared secret leaves the next saved key matching the previous query key,
    // which holds no secret value. Invalidate before resolving so the next save cannot reuse it.
    if (shouldInvalidate) {
      await askProviderInstallationAgain(queryClient, serverId, providerId);
    }
  };
  return {
    async saveValues(updates) {
      await writeValues(updates);
      // A setting can change which accounts the host reads usage for and how it refreshes them.
      await askHostUsageAgain(queryClient, serverId);
    },
    saveSecrets(updates) {
      // Read before the write, because the host's push can arrive ahead of its answer.
      const shouldInvalidate = updates.some(({ key, value }) => value === null || isStored(key));
      const write = new MutationObserver<void, Error, readonly SecretWrite[]>(queryClient, {
        mutationKey: secretWritesKey(serverId, providerId),
        // As for the other writes: the host may be reachable while the browser reports offline.
        networkMode: "always",
        // The value stays out of the variables, which every reader of the cache can see.
        mutationFn: () => sendSecrets(updates, shouldInvalidate),
        gcTime: 0,
      });
      // Until the observer lets go, the cache keeps a settled write, and the value with it.
      const variables = updates.map(({ key, value }) => ({ key, stored: value !== null }));
      return write.mutate(variables).finally(() => write.reset());
    },
  };
}
