import { useEffect } from "react";
import { useActionRegistry } from "@/actions";
import { useKeybindingRegistry } from "@/keyboard";
import { getHostRuntimeStore, isHostRuntimeConnected } from "@/runtime/host-runtime";
import { getPreferredPluginContributionHost, pluginScreensHostKey } from "../contribution-host";
import { getPluginLocation } from "../location";
import type { InstalledPlugin } from "../types";
import { connectPluginShortcuts, type PluginShortcutSource } from "./connect";
import { createPluginOwnerOrder } from "./owner-order";
import { runPluginAction } from "./run";

/** The app's rule for which host runs a plugin action. Pass it to `CoreActionsProvider`. */
export const pluginActionOwnerOrder = createPluginOwnerOrder({
  getActiveHost: () => getPluginLocation()?.serverId ?? null,
  getPreferredHost: (pluginId) =>
    getPreferredPluginContributionHost(pluginScreensHostKey(pluginId)),
  isOnline: (serverId) => isHostRuntimeConnected(getHostRuntimeStore().getSnapshot(serverId)),
});

/**
 * Registers every installed plugin's actions and keybindings with the app's
 * registries. Mount it once, inside `CoreActionsProvider`.
 */
export function PluginShortcuts({
  plugins,
}: {
  plugins: PluginShortcutSource<InstalledPlugin>;
}): null {
  const actions = useActionRegistry();
  const keybindings = useKeybindingRegistry();
  useEffect(
    () => connectPluginShortcuts({ plugins, actions, keybindings, run: runPluginAction }),
    [actions, keybindings, plugins],
  );
  return null;
}
