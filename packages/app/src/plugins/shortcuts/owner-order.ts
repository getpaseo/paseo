import type { OrderOwners } from "@/actions";
import { pluginIdOfAction } from "./ids";

export interface PluginOwnerSources {
  /** The host of the screen the user is on, if any. */
  getActiveHost(): string | null;
  /** The host the user last picked for this plugin's screens, if any. */
  getPreferredHost(pluginId: string): string | null;
  isOnline(serverId: string): boolean;
}

/**
 * Which installation runs a plugin action. Owners are host ids. A global action
 * runs on the active host, else the plugin's preferred host, else the first
 * online one. A workspace or agent action runs on the active host only, because
 * its workspace and agent live there. Offline hosts never run.
 */
export function createPluginOwnerOrder(sources: PluginOwnerSources): OrderOwners {
  return (action) => {
    const pluginId = pluginIdOfAction(action.id);
    if (pluginId === null) return action.owners;
    const hosts = action.owners.filter(
      (owner): owner is string => owner !== null && sources.isOnline(owner),
    );
    const activeHost = sources.getActiveHost();
    if (action.context !== "global") {
      return activeHost !== null && hosts.includes(activeHost) ? [activeHost] : [];
    }
    const preferred = [activeHost, sources.getPreferredHost(pluginId), ...hosts];
    return [...new Set(preferred)].filter(
      (host): host is string => host !== null && hosts.includes(host),
    );
  };
}
