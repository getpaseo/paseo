// Where an edit to a provider's declared settings goes, and the value a field stands at.
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import {
  missingRequiredSecretFields,
  type ProviderConfigField,
  type ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { MutationObserver, type QueryClient } from "@tanstack/react-query";
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";

export type SettingValue = string | boolean;

/** The value a field stands at: what is stored, else its declared default, else unset. */
export function readSettingValue(
  field: ProviderConfigField,
  values: Record<string, unknown>,
): unknown {
  if (Object.hasOwn(values, field.key)) return values[field.key];
  return "default" in field ? field.default : undefined;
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
}

export interface ProviderSettingsWriterDeps {
  serverId: string;
  providerId: string;
  /** Holds the host's config as last answered. */
  queryClient: QueryClient;
  client: Pick<DaemonClient, "patchDaemonConfig" | "setProviderInstanceSecrets"> | null;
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
  return {
    saveValue(key, value) {
      const write = new MutationObserver(queryClient, {
        scope,
        // The host may be on this machine or the local network while the browser reports offline.
        networkMode: "always",
        mutationFn: async () => {
          const config = queryClient.getQueryData<MutableDaemonConfig>(
            daemonConfigQueryKey(serverId),
          );
          // Without the stored record, the write would erase every other setting.
          if (!client || !config) throw new Error(unavailableMessage);
          const { [key]: _previous, ...others } =
            config.providers?.[providerId]?.instanceSettings ?? {};
          const instanceSettings = value === undefined ? others : { ...others, [key]: value };
          await patchDaemonConfig({
            client,
            queryClient,
            serverId,
            patch: { providers: { [providerId]: { instanceSettings } } },
          });
        },
      });
      return write.mutate();
    },
    async saveSecret(key, value) {
      if (!client) throw new Error(unavailableMessage);
      const { error } = await client.setProviderInstanceSecrets(providerId, { [key]: value });
      if (error) throw new Error(error);
    },
  };
}
