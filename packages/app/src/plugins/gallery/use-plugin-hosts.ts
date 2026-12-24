import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useShallow } from "zustand/shallow";
import type { PluginListItem, PluginUpdatePreview } from "@getpaseo/protocol/messages";
import { useFetchQueries } from "@/data/query";
import { useDaemonConfigs } from "@/hooks/use-daemon-config";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginListQueryInput } from "@/plugins/plugin-list";
import { pluginRegistry } from "@/plugins/registry";
import { canManageDaemon } from "@/devices/can-manage-access";
import { useHostFeatureAvailabilityMap, useHostFeatureMap } from "@/runtime/host-features";
import {
  useHostRuntimeConnectionStatuses,
  useHosts,
  useHostsOnFirstConnection,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { orderHostsLocalFirst } from "@/types/host-connection";
import { pluginErrorText } from "./error-text";
import type { PluginCopy, PluginHost, PluginHostState } from "./plugin-hosts";
import { pluginUpdatesQueryInput } from "./queries";

/** How a plugin runs in this app: its evaluation error, and whether its code is declined. */
interface ClientState {
  error?: string;
  declined: boolean;
}

function readClientState(serverId: string, pluginId: string): ClientState {
  return {
    error: pluginRegistry.getEvaluationError(serverId, pluginId),
    declined: pluginExecutionApprovals.getEffectiveDecision(serverId, pluginId) === "declined",
  };
}

/** Each host's plugins in this app, by server ID and then plugin ID. */
type ClientStates = Partial<Record<string, Partial<Record<string, ClientState>>>>;

function useClientStates(
  hosts: readonly { serverId: string; plugins: readonly PluginListItem[] }[],
): ClientStates {
  // Serialized so React compares by value; both stores publish for every plugin change.
  const read = () =>
    JSON.stringify(
      Object.fromEntries(
        hosts.map(({ serverId, plugins }) => [
          serverId,
          Object.fromEntries(plugins.map(({ id }) => [id, readClientState(serverId, id)])),
        ]),
      ),
    );
  const subscribe = useCallback((listener: () => void) => {
    const stopRegistry = pluginRegistry.subscribe(listener);
    const stopApprovals = pluginExecutionApprovals.subscribe(listener);
    return () => {
      stopRegistry();
      stopApprovals();
    };
  }, []);
  const states = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => JSON.parse(states), [states]);
}

function pluginCopy(
  plugin: PluginListItem,
  updates: readonly PluginUpdatePreview[],
  client: ClientState | undefined,
): PluginCopy {
  const error = client?.error ?? plugin.error ?? (plugin.status === "failed" ? "" : undefined);
  const update = updates.find(
    (preview) => preview.id === plugin.id && preview.outcome === "update",
  );
  return {
    plugin,
    update,
    error,
    blocked: error === undefined && plugin.enabled && client?.declined === true,
  };
}

/** Whether this account can change each host's plugins, in the order given. */
function useCanManageHosts(serverIds: readonly string[]): boolean[] {
  return useSessionStore(
    useShallow((state) =>
      serverIds.map((serverId) =>
        canManageDaemon(state.sessions[serverId]?.serverInfo?.permissions),
      ),
    ),
  );
}

/** Every configured host and the plugins on it, this device's host first. */
export function usePluginHosts(): PluginHost[] {
  const configured = useHosts();
  const localServerId = useLocalDaemonServerId();
  const profiles = useMemo(
    () => orderHostsLocalFirst(configured, localServerId),
    [configured, localServerId],
  );
  const serverIds = useMemo(() => profiles.map((host) => host.serverId), [profiles]);
  const connecting = useHostsOnFirstConnection(serverIds);
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const manages = useHostFeatureAvailabilityMap(serverIds, "pluginManagement");
  // COMPAT(pluginSourceUpdates): added in v0.8.0, remove gate after 2027-03-16.
  const checksUpdates = useHostFeatureMap(serverIds, "pluginSourceUpdates");
  // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
  const installsListings = useHostFeatureMap(serverIds, "pluginRegistry");
  // COMPAT(pluginSourceInstallation): added in v0.8.0; remove gate after 2027-03-16.
  const installsSources = useHostFeatureMap(serverIds, "pluginSourceInstallation");
  const configs = useDaemonConfigs(serverIds);
  const canManage = useCanManageHosts(serverIds);
  const online = (serverId: string) =>
    statuses.get(serverId) === "online" && manages.get(serverId) === true;
  const lists = useFetchQueries(
    serverIds.map((serverId) => pluginListQueryInput(serverId, online(serverId))),
  );
  const updates = useFetchQueries(
    serverIds.map((serverId, index) =>
      pluginUpdatesQueryInput(
        serverId,
        online(serverId) && canManage[index]! && checksUpdates.get(serverId) === true,
      ),
    ),
  );
  const clientStates = useClientStates(
    serverIds.map((serverId, index) => ({ serverId, plugins: lists[index]!.data ?? [] })),
  );

  return profiles.map(({ serverId, label }, index): PluginHost => {
    const list = lists[index]!;
    const available = manages.get(serverId);
    const connected = statuses.get(serverId) === "online";
    let state: PluginHostState = "loading";
    if (!connected) state = connecting.has(serverId) ? "connecting" : "offline";
    else if (available === false) state = "unsupported";
    else if (available && list.data) state = "ready";
    else if (available && list.isError) state = "failed";
    const copies = (list.data ?? []).map((plugin) =>
      pluginCopy(plugin, updates[index]!.data ?? [], clientStates[serverId]?.[plugin.id]),
    );
    return {
      serverId,
      label,
      state,
      error: state === "failed" ? pluginErrorText(list.error) : undefined,
      pluginsEnabled: configs[index] ? configs[index].pluginsEnabled === true : undefined,
      canManage: canManage[index]!,
      installs: {
        listings: installsListings.get(serverId) === true,
        sources: installsSources.get(serverId) === true,
      },
      copies,
    };
  });
}
