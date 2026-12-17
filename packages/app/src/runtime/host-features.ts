import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import type { DaemonServerInfo } from "@/stores/session-store";
import { useSessionStore } from "@/stores/session-store";
import { getHostRuntimeStore } from "./host-runtime";

export type HostFeatureName = keyof NonNullable<DaemonServerInfo["features"]>;

export interface HostFeatureSessionState {
  sessions: Record<
    string,
    | {
        serverInfo: DaemonServerInfo | null;
      }
    | undefined
  >;
}

export function hostSupportsFeature(
  serverInfo: DaemonServerInfo | null | undefined,
  feature: HostFeatureName,
): boolean {
  return serverInfo?.features?.[feature] === true;
}

export function selectHostFeature(
  state: HostFeatureSessionState,
  serverId: string,
  feature: HostFeatureName,
): boolean {
  return hostSupportsFeature(state.sessions[serverId]?.serverInfo, feature);
}

export function useHostFeature(
  serverId: string | null | undefined,
  feature: HostFeatureName,
): boolean {
  const normalizedServerId = serverId?.trim() ?? "";
  return useSessionStore((state) => selectHostFeature(state, normalizedServerId, feature));
}

export function useHostFeatureAvailability(
  serverId: string | null | undefined,
  feature: HostFeatureName,
): boolean | null {
  const normalizedServerId = serverId?.trim() ?? "";
  return useSessionStore((state) => {
    const serverInfo = state.sessions[normalizedServerId]?.serverInfo;
    return serverInfo ? hostSupportsFeature(serverInfo, feature) : null;
  });
}

export function useHostFeatureMap(
  serverIds: readonly string[],
  feature: HostFeatureName,
): ReadonlyMap<string, boolean> {
  const flags = useSessionStore(
    useShallow((state) => serverIds.map((serverId) => selectHostFeature(state, serverId, feature))),
  );

  return useMemo(
    () => new Map(serverIds.map((serverId, index) => [serverId, flags[index] === true] as const)),
    [flags, serverIds],
  );
}

export function useHostFeatureAvailabilityMap(
  serverIds: readonly string[],
  feature: HostFeatureName,
): ReadonlyMap<string, boolean | null> {
  const flags = useSessionStore(
    useShallow((state) =>
      serverIds.map((serverId) => {
        const serverInfo = state.sessions[serverId]?.serverInfo;
        return serverInfo ? hostSupportsFeature(serverInfo, feature) : null;
      }),
    ),
  );

  return useMemo(
    () => new Map(serverIds.map((serverId, index) => [serverId, flags[index]] as const)),
    [flags, serverIds],
  );
}

/** The online hosts and which of `features` each supports. Equal for the same hosts and support. */
function onlineHostFeaturesKey(features: readonly HostFeatureName[]): string {
  const runtime = getHostRuntimeStore();
  const sessions = useSessionStore.getState().sessions;
  return runtime
    .getHosts()
    .filter(({ serverId }) => runtime.getSnapshot(serverId)?.connectionStatus === "online")
    .map(({ serverId }) => {
      const support = features.map((feature) =>
        selectHostFeature({ sessions }, serverId, feature) ? 1 : 0,
      );
      return `${serverId}:${support.join("")}`;
    })
    .join(",");
}

/**
 * Calls `listener` when a host comes online or goes offline, or an online host starts or stops
 * supporting one of `features`.
 */
export function onOnlineHostFeaturesChange(
  features: readonly HostFeatureName[],
  listener: () => void,
): () => void {
  let key = onlineHostFeaturesKey(features);
  function check() {
    const next = onlineHostFeaturesKey(features);
    if (next === key) return;
    key = next;
    listener();
  }
  const stopHosts = getHostRuntimeStore().subscribeAll(check);
  const stopSessions = useSessionStore.subscribe(check);
  return () => {
    stopHosts();
    stopSessions();
  };
}
