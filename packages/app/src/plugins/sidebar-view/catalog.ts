import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import type { PluginCatalogStatus } from "../registry";
import type { InstalledPlugin } from "../types";

export interface SidebarViewEntry {
  id: string;
  title: string;
  plugin: InstalledPlugin;
  view: InstalledPlugin["sidebarViews"][number];
}

export function hasLoadingPluginCatalog(input: {
  hosts: readonly { serverId: string }[];
  hostRegistryLoaded: boolean;
  getConnectionStatus(serverId: string): HostRuntimeConnectionStatus;
  hasEverSettledConnection(serverId: string): boolean;
  getCatalogStatus(serverId: string): PluginCatalogStatus;
}): boolean {
  if (input.hosts.length === 0) return !input.hostRegistryLoaded;
  return input.hosts.some((host) => {
    if (input.getCatalogStatus(host.serverId) !== "loading") return false;
    const connectionStatus = input.getConnectionStatus(host.serverId);
    if (connectionStatus === "online") return true;
    if (connectionStatus === "offline" || connectionStatus === "error") return false;
    // Hold the cold-start skeleton only while this host's first connection attempt is in flight.
    // Unreachable hosts stay in "connecting" after all initial probes fail (and during reconnect
    // retries) once hasEverSettledConnection is true, so they must not block fallback.
    return !input.hasEverSettledConnection(host.serverId);
  });
}

export function sidebarViews(plugins: readonly InstalledPlugin[]): SidebarViewEntry[] {
  const entries = new Map<string, SidebarViewEntry>();
  for (const plugin of plugins) {
    for (const view of plugin.sidebarViews) {
      const id = `${plugin.id}/${view.id}`;
      if (!entries.has(id))
        entries.set(id, {
          id,
          title: plugin.i18n.resolve(view.title, plugin.locale),
          plugin,
          view,
        });
    }
  }
  return [...entries.values()];
}
