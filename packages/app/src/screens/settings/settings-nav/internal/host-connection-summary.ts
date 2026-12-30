import { useTranslation } from "react-i18next";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { describeDisplayedConnection } from "@/hosts/connection-display";
import { resolveHostRefusal } from "@/hosts/host-refusal";
import { useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import { formatLatency } from "@/utils/latency";

/**
 * Nothing on the host answers. Its first connection attempt may still succeed, so the host is not
 * offline until that ends; later attempts are retries, and the host stays offline through them.
 */
export function useIsHostOffline(serverId: string): boolean {
  const snapshot = useHostRuntimeSnapshot(serverId);
  return snapshot?.hasEverSettledConnection === true && snapshot.connectionStatus !== "online";
}

/** How this app reaches the host right now, such as "Relay · 263ms", or why it does not. */
export function useHostConnectionSummary(serverId: string): string | undefined {
  const { t } = useTranslation();
  const hosts = useHosts();
  const isLocalHost = useIsLocalDaemon(serverId);
  const isOffline = useIsHostOffline(serverId);
  const snapshot = useHostRuntimeSnapshot(serverId);
  const host = hosts.find((entry) => entry.serverId === serverId);
  if (!host) return undefined;
  if (isOffline) {
    const rejection = snapshot?.helloRejection;
    return rejection
      ? resolveHostRefusal({ rejection, hostName: host.label, t }).shortStatus
      : t("common.connectionStatus.offline");
  }
  if (snapshot?.connectionStatus !== "online") return t("common.connectionStatus.connecting");
  const route = describeDisplayedConnection({
    host,
    activeConnection: snapshot.activeConnection,
    isLocalHost,
    hosts,
  })?.compact;
  const probe = snapshot.activeConnectionId
    ? snapshot.probeByConnectionId.get(snapshot.activeConnectionId)
    : undefined;
  const parts: string[] = [];
  if (route) parts.push(t(`settings.host.connectionKinds.${route.kind}`));
  if (probe?.status === "available") parts.push(formatLatency(probe.latencyMs));
  return parts.join(" · ") || undefined;
}
