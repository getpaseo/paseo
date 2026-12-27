import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import type { PluginCatalogStatus } from "../registry";
import type { InstalledPlugin } from "../types";

export interface SidebarViewEntry {
  id: string;
  legacyId: string;
  serverId: string;
  title: string;
  plugin: InstalledPlugin;
  view: InstalledPlugin["sidebarViews"][number];
}

export function legacySidebarViewId(pluginId: string, viewId: string): string {
  return `${pluginId}/${viewId}`;
}

export function sidebarViewId(serverId: string, pluginId: string, viewId: string): string {
  return `${serverId}/${legacySidebarViewId(pluginId, viewId)}`;
}

export function parseSidebarViewSelection(
  selection: string,
): { serverId: string | null; legacyId: string } | null {
  if (!selection.includes("/")) return null;
  const parts = selection.split("/");
  const first = parts[0];
  // A legacy selection can include an npm scope, e.g. @scope/plugin/view.
  if (parts.length >= 3 && first && !first.startsWith("@")) {
    return { serverId: first, legacyId: parts.slice(1).join("/") };
  }
  return { serverId: null, legacyId: selection };
}

export function hasLoadingPluginCatalog(input: {
  hosts: readonly { serverId: string }[];
  hostRegistryLoaded: boolean;
  selection?: string;
  getConnectionStatus(serverId: string): HostRuntimeConnectionStatus | "disconnected";
  getCatalogStatus(serverId: string): PluginCatalogStatus;
}): boolean {
  if (!input.hostRegistryLoaded) return true;
  const selectedHost = parseSidebarViewSelection(input.selection ?? "")?.serverId;
  return input.hosts.some((host) => {
    if (selectedHost && host.serverId !== selectedHost) return false;
    if (input.getCatalogStatus(host.serverId) !== "loading") return false;
    const status = input.getConnectionStatus(host.serverId);
    return status !== "offline" && status !== "disconnected" && status !== "error";
  });
}

export function sidebarViews(
  plugins: readonly InstalledPlugin[],
  options?: { hosts?: readonly { serverId: string }[]; localServerId?: string | null },
): SidebarViewEntry[] {
  const byHost = new Map<string, Map<string, SidebarViewEntry>>();
  // Seed the map in display order. Unconfigured hosts follow in installation order.
  if (options?.localServerId) byHost.set(options.localServerId, new Map());
  for (const { serverId } of options?.hosts ?? []) {
    byHost.set(serverId, new Map());
  }
  for (const plugin of plugins) {
    const { serverId } = plugin;
    let entries = byHost.get(serverId);
    if (!entries) {
      entries = new Map();
      byHost.set(serverId, entries);
    }
    for (const view of plugin.sidebarViews) {
      const id = sidebarViewId(serverId, plugin.id, view.id);
      if (entries.has(id)) continue;
      entries.set(id, {
        id,
        legacyId: legacySidebarViewId(plugin.id, view.id),
        serverId,
        title: plugin.i18n.resolve(view.title, plugin.locale),
        plugin,
        view,
      });
    }
  }
  const views: SidebarViewEntry[] = [];
  for (const entries of byHost.values()) views.push(...entries.values());
  return views;
}

export function resolveSidebarView(
  views: readonly SidebarViewEntry[],
  selection: string,
  localServerId?: string | null,
): SidebarViewEntry | undefined {
  if (selection === "default") return undefined;
  const exact = views.find((entry) => entry.id === selection);
  if (exact) return exact;
  const matches = views.filter((entry) => entry.legacyId === selection);
  if (!localServerId) return matches[0];
  return matches.find((entry) => entry.serverId === localServerId) ?? matches[0];
}
