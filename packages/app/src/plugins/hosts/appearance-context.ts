import { observeQuery } from "@/data/query";
import { queryClient } from "@/data/query-client";
import {
  type LocalDaemonServerIdState,
  localDaemonServerIdQueryOptions,
  toLocalDaemonServerIdState,
} from "@/hooks/use-is-local-daemon";
import { useSessionStore } from "@/stores/session-store";
import type { PluginHostAppearanceContext } from "./index";

function machineKindsKey(state: ReturnType<typeof useSessionStore.getState>): string {
  return Object.entries(state.sessions)
    .map(([serverId, session]) => `${serverId}\u0000${session.serverInfo?.machineKind ?? ""}`)
    .join("\u0001");
}

/**
 * The sidebar badge's inputs outside the host registry: each host's detected machine kind from
 * the session store, and the desktop daemon's server id from the same cached query the sidebar's
 * `useLocalDaemonServerIdState` observes (observing it also starts that query if no screen has).
 */
export function createPluginHostAppearanceContext(): PluginHostAppearanceContext {
  const localDaemon = localDaemonServerIdQueryOptions();
  return {
    getDetectedMachineKind: (serverId) =>
      useSessionStore.getState().sessions[serverId]?.serverInfo?.machineKind ?? null,
    getLocalServerId: () => {
      const state = queryClient.getQueryState<LocalDaemonServerIdState>(localDaemon.queryKey);
      return toLocalDaemonServerIdState({ isError: state?.status === "error", data: state?.data });
    },
    subscribe(listener) {
      const unsubscribeMachineKinds = useSessionStore.subscribe(machineKindsKey, () => listener());
      const unsubscribeLocalDaemon = observeQuery(localDaemon, queryClient, listener);
      return () => {
        unsubscribeMachineKinds();
        unsubscribeLocalDaemon();
      };
    },
  };
}
