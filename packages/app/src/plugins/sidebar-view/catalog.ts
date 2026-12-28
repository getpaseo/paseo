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
  getCatalogStatus(serverId: string): PluginCatalogStatus;
}): boolean {
  if (input.hosts.length === 0) return !input.hostRegistryLoaded;
  return input.hosts.some((host) => {
    if (input.getCatalogStatus(host.serverId) !== "loading") return false;
    const connectionStatus = input.getConnectionStatus(host.serverId);
    return connectionStatus !== "offline" && connectionStatus !== "error";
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
