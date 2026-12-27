import { useMemo } from "react";
import { usePluginCommands, type PluginCommands } from "./commands";
import { hostPlugins, type HostPlugins } from "./plugin-hosts";
import { usePluginHosts } from "./use-plugin-hosts";

/** What every part of Plugins reads: the hosts, the plugins on them, and what can be done. */
export interface PluginGallery extends HostPlugins {
  commands: PluginCommands;
}

export function usePluginGallery(): PluginGallery {
  const hosts = usePluginHosts();
  const commands = usePluginCommands(hosts);
  const plugins = useMemo(() => hostPlugins(hosts), [hosts]);
  return useMemo(() => ({ ...plugins, commands }), [commands, plugins]);
}
