import type { PluginIcon } from "@getpaseo/plugin/client";
import type { InstalledPlugin } from "../types";

/** What a row fits left of Archive and still shows most of its title in a narrow sidebar. */
export const MAX_WORKSPACE_ROW_BUTTONS = 2;

/** One menu item that is also offered as a row button, coalesced across the hosts that have it. */
export interface PluginWorkspaceRowButton {
  /** `<pluginId>/<itemId>`: the key its Show toggle is stored under. */
  key: string;
  pluginId: string;
  itemId: string;
  title: string;
  icon: PluginIcon;
  shown: boolean;
}

export function workspaceRowButtonKey(pluginId: string, itemId: string): string {
  return `${pluginId}/${itemId}`;
}

/**
 * Every button on offer and whether it shows. Buttons the user turned on come first; ones they have
 * never toggled fill the places left, so a new plugin's button never displaces a chosen one.
 */
export function resolveWorkspaceRowButtons(
  plugins: readonly InstalledPlugin[],
  choices: Readonly<Record<string, boolean>>,
): PluginWorkspaceRowButton[] {
  const buttons = new Map<string, PluginWorkspaceRowButton>();
  for (const plugin of plugins) {
    for (const item of plugin.workspaceRowMenuItems) {
      const key = workspaceRowButtonKey(plugin.id, item.id);
      if (!item.button || buttons.has(key)) continue;
      buttons.set(key, {
        key,
        pluginId: plugin.id,
        itemId: item.id,
        title: plugin.i18n.resolve(item.title, plugin.locale),
        icon: item.button.icon,
        shown: false,
      });
    }
  }
  const keys = [...buttons.keys()];
  const chosen = keys.filter((key) => choices[key] === true);
  const untouched = keys.filter((key) => choices[key] === undefined);
  for (const key of [...chosen, ...untouched].slice(0, MAX_WORKSPACE_ROW_BUTTONS)) {
    buttons.get(key)!.shown = true;
  }
  return [...buttons.values()];
}

/**
 * The choices to store when the user toggles one button. It records every button as it stands, so
 * hiding one does not bring up another that was waiting for its place.
 */
export function toggleWorkspaceRowButton(
  buttons: readonly PluginWorkspaceRowButton[],
  key: string,
): Record<string, boolean> {
  return Object.fromEntries(
    buttons.map((button) => [button.key, button.key === key ? !button.shown : button.shown]),
  );
}
