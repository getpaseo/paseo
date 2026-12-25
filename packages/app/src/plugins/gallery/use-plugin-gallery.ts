import { useMemo } from "react";
import { usePluginCommands, type PluginCommands } from "./commands";
import {
  hostPlugins,
  resolvePluginScope,
  type HostPlugins,
  type PluginHost,
  type PluginScope,
} from "./plugin-hosts";
import { useChosenPluginHost } from "./scope-store";
import { usePluginHosts } from "./use-plugin-hosts";

/** What every part of Plugins reads: the hosts, which of them are shown, and what can be done. */
export interface PluginGallery extends HostPlugins {
  scope: PluginScope;
  /** The hosts in the scope. */
  shown: readonly PluginHost[];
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
  const plugins = useMemo(() => hostPlugins(hosts), [hosts]);
  return useMemo(() => ({ ...plugins, scope, shown, commands }), [commands, plugins, scope, shown]);
}
