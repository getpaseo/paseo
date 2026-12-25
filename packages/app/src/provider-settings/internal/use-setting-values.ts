import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import type { ProviderInstanceSettingsSnapshot } from "@getpaseo/protocol/provider-config";
import { matchMutation, matchQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import {
  applyPendingPicks,
  readSettingValues,
  settingWritesKey,
  type SettingWrite,
} from "./instance-settings";

/**
 * What a provider's settings controls show: the host's config, with the picks still under way.
 *
 * It reads the caches itself so a pick renders in the press that made it. `useMutationState` and
 * `useQuery` report on a later timer, which paints one frame of the old value.
 */
export function useSettingValues({
  serverId,
  providerId,
  fields,
}: {
  serverId: string;
  providerId: string;
  fields: ProviderInstanceSettingsSnapshot["fields"];
}): Record<string, unknown> {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => {
      const config = { queryKey: daemonConfigQueryKey(serverId), exact: true };
      const writes = { mutationKey: settingWritesKey(serverId, providerId) };
      const stopWatchingWrites = queryClient.getMutationCache().subscribe(({ mutation }) => {
        if (mutation && matchMutation(writes, mutation)) onChange();
      });
      const stopWatchingConfig = queryClient.getQueryCache().subscribe(({ query }) => {
        if (matchQuery(config, query)) onChange();
      });
      return () => {
        stopWatchingWrites();
        stopWatchingConfig();
      };
    },
    [providerId, queryClient, serverId],
  );
  // Both are read together: a write that just landed is gone from one and already in the other.
  const read = () => {
    const config = queryClient.getQueryData<MutableDaemonConfig>(daemonConfigQueryKey(serverId));
    const writes = queryClient
      .getMutationCache()
      .findAll({ mutationKey: settingWritesKey(serverId, providerId), status: "pending" })
      .map((mutation) => mutation.state.variables as SettingWrite);
    const saved = config ? readSettingValues(fields, config, providerId) : {};
    return JSON.stringify(applyPendingPicks(fields, saved, writes));
  };
  const shown = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => JSON.parse(shown) as Record<string, unknown>, [shown]);
}
