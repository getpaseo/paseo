import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useLocalDaemonServerId, useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import {
  readHostBadgeMachineKinds,
  selectHostBadges,
  type HostAppearanceSource,
  type HostBadgeModel,
} from "@/hosts/appearance";
import { useSessionStore } from "@/stores/session-store";

const NO_HOSTS: readonly HostAppearanceSource[] = [];
/**
 * Every host's badge, resolved from the host registry, local-host detection, daemon-reported
 * machine kind, and each host's own appearance. `enabled` is the caller's own "off" — a surface
 * that has its own reason to hide badges passes false rather than filtering the result, so the
 * per-host setting stays the only thing that decides name vs icon vs hidden.
 */
export function useHostBadges({
  enabled,
  serverIds,
}: {
  enabled: boolean;
  serverIds?: ReadonlySet<string>;
}): ReadonlyMap<string, HostBadgeModel> {
  const hosts = useHosts();
  const badgeHosts = useMemo(() => {
    if (!enabled) return NO_HOSTS;
    return serverIds ? getHostRuntimeStore().getScopedHosts(serverIds) : hosts;
  }, [enabled, hosts, serverIds]);
  const localServerId = useLocalDaemonServerId();
  const localDaemon = useLocalDaemonServerIdState();
  const detectedMachineKinds = useSessionStore(
    useShallow((state) => readHostBadgeMachineKinds(badgeHosts, state.sessions, enabled)),
  );
  return useMemo(() => {
    const detectedMachineKindByServerId = new Map<string, string | null>(
      Object.entries(detectedMachineKinds),
    );
    return selectHostBadges({
      hosts: badgeHosts,
      localServerId,
      localHostResolutionPending: localDaemon.status !== "resolved",
      detectedMachineKindByServerId,
      enabled,
    });
  }, [badgeHosts, localDaemon.status, localServerId, detectedMachineKinds, enabled]);
}
