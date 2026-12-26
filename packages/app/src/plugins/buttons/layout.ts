/** Maximum width of a single inline plugin button in the workspace header. */
export const PLUGIN_HEADER_BUTTON_MAX_WIDTH = 160;

/** Window width threshold above which `PluginHeaderButtons` displays up to 3 inline buttons. */
export const PLUGIN_HEADER_WIDE_LIMIT_THRESHOLD = 1100;

/** Number of plugin buttons `PluginHeaderButtons` renders inline before overflowing to `⋯`. */
export function resolvePluginHeaderButtonLimit(compact: boolean, windowWidth: number): number {
  return compact || windowWidth < PLUGIN_HEADER_WIDE_LIMIT_THRESHOLD ? 1 : 3;
}
