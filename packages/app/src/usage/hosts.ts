import { useCallback, useMemo } from "react";
import { useAppSettings } from "@/hooks/use-settings";
import { useRouteLocationSelector, type RouteLocation } from "@/navigation/route-location";
import { useHostRegistryLoaded } from "@/runtime/host-runtime";
import { useLastWorkspaceServerId } from "@/stores/navigation-active-workspace-store";
import {
  isUsageHostPending,
  resolveUsageHostId,
  resolveUsageModalHostId,
  type UsageHost,
  type UsageHostChoice,
} from "./model";
import { setUsageHost } from "./preferences";
import { useUsageHosts } from "./queries";

function selectActiveWorkspaceServerId(location: RouteLocation): string | null {
  return location.activeWorkspace?.serverId ?? null;
}

/** The active workspace's host; off a workspace route, the last workspace visited. */
function useActiveServerId(): string | null {
  const activeServerId = useRouteLocationSelector(selectActiveWorkspaceServerId);
  const lastServerId = useLastWorkspaceServerId();
  return activeServerId ?? lastServerId ?? null;
}

function useUsageHostChoice(): UsageHostChoice {
  const { settings } = useAppSettings();
  return {
    pickedServerId: settings.usage.serverId,
    activeServerId: useActiveServerId(),
    hosts: useUsageHosts(),
  };
}

/**
 * The host the sidebar Usage row reads, or null when none reports usage; `pending` while that is
 * only because the saved hosts are still loading or one is still connecting.
 */
export function useSidebarUsageHost(): { serverId: string | null; pending: boolean } {
  const choice = useUsageHostChoice();
  const hostsLoaded = useHostRegistryLoaded();
  const serverId = resolveUsageHostId(choice);
  return { serverId, pending: serverId === null && (!hostsLoaded || isUsageHostPending(choice)) };
}

/**
 * The host the Usage modal shows, and the hosts to pick from. A pick
 * is saved on the device, so the sidebar Usage row and later visits show the same host.
 */
export function useUsageHostSelection(): {
  serverId: string | null;
  connectedHosts: UsageHost[];
  select: (serverId: string) => void;
} {
  const { updateSettings } = useAppSettings();
  const choice = useUsageHostChoice();
  const connectedHosts = useMemo(
    () => choice.hosts.filter((host) => host.isConnected),
    [choice.hosts],
  );
  const select = useCallback(
    (serverId: string) => {
      void updateSettings((current) => ({ usage: setUsageHost(current.usage, serverId) }));
    },
    [updateSettings],
  );
  return { serverId: resolveUsageModalHostId(choice), connectedHosts, select };
}

/** The hosts to choose between, and which one is shown. */
export interface UsageHostSelection {
  hosts: UsageHost[];
  serverId: string;
  onSelect: (serverId: string) => void;
}

/** Whether there is more than one host to show usage for. */
export function hasHostChoice(
  hostSelection: UsageHostSelection | undefined,
): hostSelection is UsageHostSelection {
  return (hostSelection?.hosts.length ?? 0) > 1;
}
