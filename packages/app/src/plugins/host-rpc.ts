import type { PluginInstallationHost } from "@getpaseo/plugin/client";
import { readLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { getPluginClientApi } from "./client-state/api";
import { pluginRegistry } from "./registry";
import type { InstalledPlugin } from "./types";

type PluginInvoke = InstalledPlugin["invoke"];

interface PluginHostRoutingSource {
  /** Installations the app runs, across every host. */
  getInstallations(): readonly Pick<InstalledPlugin, "id" | "serverId" | "invoke">[];
  /** Configured hosts with their labels and connection status. */
  getHosts(): readonly { serverId: string; label: string; status: string }[];
  /** Server ID of the desktop app's built-in daemon, or null. */
  getThisDeviceServerId(): string | null;
}

/** Routes a plugin's RPCs and host list over every host where the same plugin id is installed. */
export function createPluginHostRouting(
  plugin: Pick<InstalledPlugin, "id" | "serverId" | "invoke">,
  source: PluginHostRoutingSource,
) {
  function hosts(): readonly PluginInstallationHost[] {
    const installed = new Set(
      source
        .getInstallations()
        .filter((installation) => installation.id === plugin.id)
        .map((installation) => installation.serverId),
    );
    const thisDevice = source.getThisDeviceServerId();
    return source
      .getHosts()
      .filter((host) => installed.has(host.serverId))
      .map((host) => ({
        id: host.serverId,
        label: host.label,
        connected: host.status === "online",
        isThisDevice: host.serverId === thisDevice,
      }));
  }

  function resolveInvoke(host: string | undefined): PluginInvoke {
    if (host === undefined || host === plugin.serverId) return plugin.invoke;
    const target = source
      .getInstallations()
      .find((installation) => installation.id === plugin.id && installation.serverId === host);
    if (!target) throw new Error(`Plugin ${plugin.id} is not installed on Paseo host: ${host}`);
    const status = source.getHosts().find((entry) => entry.serverId === host)?.status;
    if (status !== "online") throw new Error(`Paseo host is disconnected: ${host}`);
    return target.invoke;
  }

  return { hosts, resolveInvoke };
}

export function getPluginHostRouting(plugin: InstalledPlugin) {
  const appHosts = getPluginClientApi(plugin).hosts;
  return createPluginHostRouting(plugin, {
    getInstallations: pluginRegistry.getSnapshot,
    getHosts: appHosts.getSnapshot,
    getThisDeviceServerId: readLocalDaemonServerId,
  });
}
