/** The sidebar footer's icon line, in row order. */
export const SIDEBAR_FOOTER_ACTIONS = [
  "add-project",
  "usage",
  "hosts",
  "schedules",
  "archived",
  "help",
  "settings",
] as const;

export type SidebarFooterAction = (typeof SIDEBAR_FOOTER_ACTIONS)[number];

const WITHOUT_USAGE = SIDEBAR_FOOTER_ACTIONS.filter((action) => action !== "usage");

/**
 * The icon line's actions. While the sidebar Usage item is on it is the way to Usage, so the line
 * leaves its own Usage icon out instead of offering a second one right below it.
 */
export function sidebarFooterActions(input: {
  usageItemShown: boolean;
}): readonly SidebarFooterAction[] {
  return input.usageItemShown ? WITHOUT_USAGE : SIDEBAR_FOOTER_ACTIONS;
}

/** The order actions keep their place in a row too narrow for all of them. */
const KEEP_AFTER_PLUGIN_ACTIONS: readonly SidebarFooterAction[] = [
  "hosts",
  "schedules",
  "archived",
  "usage",
  "help",
];

/** Measured widths land a hair under the exact sum of their parts. */
const MEASUREMENT_TOLERANCE = 0.5;

export interface SidebarFooterLayout<Action extends string = SidebarFooterAction> {
  /** Actions drawn in the row, in row order. */
  inline: Action[];
  /** Actions behind the overflow caret, in row order. Empty when everything fits. */
  overflow: Action[];
}

/**
 * Splits the footer's actions between the row and the overflow menu. Buttons keep their full size;
 * when they don't all fit, the caret takes one slot and the actions that lose their place move
 * behind it, Help first and Settings last. Nothing is placed until the row has a measured width.
 */
export function resolveSidebarFooterLayout<PluginAction extends string = never>(input: {
  rowWidth: number;
  controlSize: number;
  rowPadding: number;
  actions: readonly SidebarFooterAction[];
  pluginActions?: readonly PluginAction[];
}): SidebarFooterLayout<SidebarFooterAction | PluginAction> {
  const { rowWidth, controlSize, rowPadding, pluginActions = [] } = input;
  const actions = [...input.actions, ...pluginActions];
  // An unmeasured row stays empty: any guess would paint a clipped row for a frame on a narrow
  // sidebar before the real width arrives.
  if (rowWidth <= 0) {
    return { inline: [], overflow: [] };
  }
  const slots = Math.floor(
    (rowWidth - rowPadding * 2 + MEASUREMENT_TOLERANCE) / Math.max(controlSize, 1),
  );
  if (slots >= actions.length) {
    return { inline: actions, overflow: [] };
  }
  const inlineCount = Math.max(slots - 1, 0);
  const kept = new Set(
    (["settings", "add-project", ...pluginActions, ...KEEP_AFTER_PLUGIN_ACTIONS] as const)
      .filter((action) => actions.includes(action))
      .slice(0, inlineCount),
  );
  return {
    inline: actions.filter((action) => kept.has(action)),
    overflow: actions.filter((action) => !kept.has(action)),
  };
}
