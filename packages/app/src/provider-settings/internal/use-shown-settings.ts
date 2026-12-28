import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import type { ProviderInstanceSettingsSnapshot } from "@getpaseo/protocol/provider-config";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { providersSnapshotQueryKey } from "@/data/providers-snapshot";
import {
  applyPendingPicks,
  cachedInstanceSettings,
  pendingSecretStatus,
  pendingSettingWrites,
  readMissingSecret,
  readSettingValues,
  secretWritesKey,
  settingWritesKey,
} from "./instance-settings";
import { useCacheRead } from "./use-cache-read";

const NOTHING = { values: {}, missingSecret: null };

/**
 * The values a provider's controls show, and the secret the page still lacks: the host's latest
 * config and secrets, with the picks and secret writes still under way. The controls and the
 * sections that depend on them read this, so both change in the frame of a press.
 */
export function useShownSettings({
  serverId,
  providerId,
  settings,
}: {
  serverId: string;
  providerId: string;
  /** From the host's snapshot; absent when the host reports no settings for this provider. */
  settings: ProviderInstanceSettingsSnapshot | undefined;
}): { values: Record<string, unknown>; missingSecret: string | null } {
  const queryClient = useQueryClient();
  const watched = useMemo(
    () => ({
      queries: [daemonConfigQueryKey(serverId), providersSnapshotQueryKey(serverId)],
      writes: [settingWritesKey(serverId, providerId), secretWritesKey(serverId, providerId)],
    }),
    [providerId, serverId],
  );
  // All are read together: a write that just landed is gone from one and already in another.
  const read = () => {
    if (!settings) return "";
    const config = queryClient.getQueryData<MutableDaemonConfig>(daemonConfigQueryKey(serverId));
    const saved = config ? readSettingValues(settings.fields, config, providerId) : settings.values;
    const stored = cachedInstanceSettings(queryClient, serverId, providerId) ?? settings;
    const picks = pendingSettingWrites(queryClient, serverId, providerId);
    return JSON.stringify({
      values: applyPendingPicks(settings.fields, saved, picks),
      secretStatus: pendingSecretStatus(queryClient, serverId, providerId, stored.secretStatus),
    });
  };
  const shown = useCacheRead(watched, read);
  return useMemo(() => {
    if (!settings) return NOTHING;
    const current = JSON.parse(shown) as Pick<
      ProviderInstanceSettingsSnapshot,
      "values" | "secretStatus"
    >;
    return {
      values: current.values,
      missingSecret: readMissingSecret({ ...settings, ...current }),
    };
  }, [settings, shown]);
}
