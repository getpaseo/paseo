/**
 * The rows of Paseo's left sidebar on this client, as Settings > Sidebar lists them. The setting is
 * per device, like that page.
 */
export interface PluginSidebarItems {
  /** Returns the same object until the rows or their visibility change. */
  get(): PluginSidebarItemsState;
  /**
   * Calls `listener` after the state `get` returns changes. Returns the unsubscribe function.
   * Paseo releases what is left when the plugin stops.
   */
  subscribe(listener: () => void): () => void;
  /**
   * Shows or hides a row, as its switch in Settings > Sidebar does. Rejects for a key that is in
   * neither section.
   */
  setVisible(key: string, visible: boolean): Promise<void>;
}

export interface PluginSidebarItemsState {
  /** The rows above the workspace list, in display order, hidden ones included. */
  readonly header: readonly PluginSidebarItem[];
  /** The rows above the sidebar's bottom line, in display order, hidden ones included. */
  readonly footer: readonly PluginSidebarItem[];
}

export interface PluginSidebarItem {
  /**
   * Paseo's own rows: `new-workspace`, `history`, `search`, `schedules` and `usage`. A plugin's
   * row: `plugin:<pluginId>:<id>`, with the id it was registered with.
   */
  readonly key: string;
  readonly visible: boolean;
}
