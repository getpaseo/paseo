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
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";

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
    .map((mutation) => mutation.state.variables as SettingWrite);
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
  /** `undefined` unsets the field, so its default applies again. */
  saveValue: (key: string, value: SettingValue | undefined) => Promise<void>;
  /** `null` clears the secret. Secrets go to the host's secret store, never to config.json. */
  saveSecret: (key: string, value: string | null) => Promise<void>;
  /** Whether a value for this field is still on its way to the host. */
  isSaving: (key: string) => boolean;
}

export interface ProviderSettingsWriterDeps {
  serverId: string;
  providerId: string;
  /** Holds the host's config as last answered. */
  queryClient: QueryClient;
  client: Pick<
    DaemonClient,
    "patchDaemonConfig" | "setProviderInstanceSecrets" | "getProvidersSnapshot"
  > | null;
  /** Said when there is no host to write to, or its config has not loaded. */
  unavailableMessage: string;
}

export function createProviderSettingsWriter({
  serverId,
  providerId,
  queryClient,
  client,
  unavailableMessage,
}: ProviderSettingsWriterDeps): ProviderSettingsWriter {
  // The host replaces `instanceSettings` whole, so a write sends every stored value. The scope runs
  // writes for one host and provider one at a time, across every form that makes them, so each
  // reads what the one before it stored.
  const scope = { id: `provider-settings:${serverId}:${providerId}` };
  const isStored = (key: string) => {
    const snapshot = queryClient.getQueryData<GetProvidersSnapshotResponseMessage["payload"]>(
      providersSnapshotQueryKey(serverId),
    );
    const entry = snapshot?.entries.find((candidate) => candidate.provider === providerId);
    return entry?.instanceSettings?.secretStatus[key] === true;
  };
  return {
    saveValue(key, value) {
      const write = new MutationObserver<void, Error, SettingWrite>(queryClient, {
        mutationKey: settingWritesKey(serverId, providerId),
        scope,
        // The host may be on this machine or the local network while the browser reports offline.
        networkMode: "always",
        mutationFn: async (next) => {
          const config = queryClient.getQueryData<MutableDaemonConfig>(
            daemonConfigQueryKey(serverId),
          );
          // Without the stored record, the write would erase every other setting.
          if (!client || !config) throw new Error(unavailableMessage);
          const { [key]: _previous, ...others } =
            config.providers?.[providerId]?.instanceSettings ?? {};
          const instanceSettings =
            next.value === undefined ? others : { ...others, [key]: next.value };
          await patchDaemonConfig({
            client,
            queryClient,
            serverId,
            patch: { providers: { [providerId]: { instanceSettings } } },
          });
        },
      });
      return write.mutate({ key, value });
    },
    isSaving(key) {
      return pendingSettingWrites(queryClient, serverId, providerId).some(
        (write) => write.key === key,
      );
    },
    async saveSecret(key, value) {
      if (!client) throw new Error(unavailableMessage);
      // Read before the write, because the host's push can arrive ahead of its answer.
      const replaced = value !== null && isStored(key);
      const { error } = await client.setProviderInstanceSecrets(providerId, { [key]: value });
      if (error) throw new Error(error);
      // The answer does not update the snapshot, which is the only record of whether a secret is
      // stored. Resolve once it has been read again, so the field never reads "Not set" meanwhile.
      // The secret is saved either way: a failed read is repaired by the host's next push.
      await replaceProvidersSnapshotFetch({ client, queryClient, serverId, cwd: null }).catch(
        () => {},
      );
      // A replaced secret publishes the same settings as before, so nothing else would ask again.
      if (replaced) askProviderInstallationAgain(queryClient, serverId, providerId);
    },
  };
}
