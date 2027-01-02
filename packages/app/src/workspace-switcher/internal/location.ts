import type { PluginScreenParams } from "@getpaseo/plugin/client";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

/** A plugin screen the user opened, with the params it was last opened with. */
export interface SwitcherScreenLocation {
  serverId: string;
  pluginId: string;
  screenId: string;
  params: PluginScreenParams;
}

/** A place Ctrl+Tab returns to: a workspace or a plugin screen. */
export type SwitcherLocation = ActiveWorkspaceSelection | SwitcherScreenLocation;

export function isScreenLocation(location: SwitcherLocation): location is SwitcherScreenLocation {
  return "screenId" in location;
}

/**
 * One key per place. A workspace keys as `serverId:workspaceId`, the key its candidate already has;
 * a screen keys without its params, so opening it again with other params replaces its entry.
 */
export function switcherLocationKey(location: SwitcherLocation): string {
  if (isScreenLocation(location)) {
    return `screen:${location.serverId}:${location.pluginId}:${location.screenId}`;
  }
  return `${location.serverId}:${location.workspaceId}`;
}
