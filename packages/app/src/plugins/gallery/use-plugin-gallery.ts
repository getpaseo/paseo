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
 * Shows the host last chosen in the filter. Null until that choice is known, so the screen never
 * opens on another host first.
 */
export function usePluginGallery(): PluginGallery | null {
  const chosen = useChosenPluginHost();
  const gallery = useGalleryOn(chosen ?? null);
  return chosen === undefined ? null : gallery;
}

/** Shows every host, whatever the filter is on. */
export function useEveryHostGallery(): PluginGallery {
  return useGalleryOn(null);
}

function useGalleryOn(chosen: string | null): PluginGallery {
  const hosts = usePluginHosts();
  const scope = useMemo(() => resolvePluginScope(hosts, chosen), [chosen, hosts]);
  const shown = useMemo(() => (scope.kind === "host" ? [scope.host] : hosts), [hosts, scope]);
  const commands = usePluginCommands(hosts, shown);
  return useMemo(() => {
    const plugins = pluginsAcrossHosts(hosts);
    return {
      hosts,
      scope,
      shown,
      plugins,
      byListing: pluginsByListing(plugins),
      commands,
    };
  }, [commands, hosts, scope, shown]);
}
