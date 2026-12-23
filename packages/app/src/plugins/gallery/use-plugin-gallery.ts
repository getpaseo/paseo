import { useMemo } from "react";
import { usePluginCommands, type PluginCommands } from "./commands";
import {
  pluginsAcrossHosts,
  pluginsByListing,
  resolvePluginScope,
  type PluginAcrossHosts,
  type PluginHost,
  type PluginScope,
} from "./plugin-hosts";
import { useChosenPluginHost } from "./scope-store";
import { usePluginHosts } from "./use-plugin-hosts";

/** What every part of Plugins reads: the hosts, which of them are shown, and what can be done. */
export interface PluginGallery {
  hosts: readonly PluginHost[];
  scope: PluginScope;
  /** The hosts in the scope. */
  shown: readonly PluginHost[];
  /** Every plugin on every ready host, whatever the scope. */
  plugins: readonly PluginAcrossHosts[];
  /** The same plugins by the directory listing they came from. */
  byListing: ReadonlyMap<string, PluginAcrossHosts>;
  commands: PluginCommands;
}

/**
 * Shows the host given, or the one last chosen in the filter. Null until that choice is known, so
 * the screen never opens on another host first.
 */
export function usePluginGallery(serverId?: string): PluginGallery | null {
  const remembered = useChosenPluginHost();
  const chosen = serverId ?? remembered;
  const hosts = usePluginHosts();
  const commands = usePluginCommands(hosts);
  return useMemo(() => {
    if (chosen === undefined) return null;
    const plugins = pluginsAcrossHosts(hosts);
    const scope = resolvePluginScope(hosts, chosen);
    return {
      hosts,
      scope,
      shown: scope.kind === "host" ? [scope.host] : hosts,
      plugins,
      byListing: pluginsByListing(plugins),
      commands,
    };
  }, [chosen, commands, hosts]);
}
