import { TOOLBAR_CONTROL_SIZES, type ControlSizing } from "@/components/ui/control-geometry";
import {
  FLOATING_CAPSULE_PITCH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";
import type { ToolbarStyle } from "@/components/ui/toolbar-chrome-model";

/**
 * Extra horizontal chrome consumed by two wide-touch `48pt` footer capsules (`40pt` pitch):
 * two `8pt` capsule end allowances plus the `12pt` minimum gap between clusters.
 */
export const WIDE_TOUCH_FOOTER_CLUSTER_OVERHEAD =
  2 * (FLOATING_CONTROL_SIZE - FLOATING_CAPSULE_PITCH) + FLOATING_GAP;

/**
 * Derives the footer row's pitch, horizontal rail padding, and capsule overhead from the resolved
 * toolbar style so `resolveSidebarFooterLayout` stays aligned with the rendered chrome.
 */
export function resolveSidebarFooterMetrics(input: {
  toolbarStyle: ToolbarStyle;
  sizing: ControlSizing;
  bareRowPadding: number;
}): { controlSize: number; rowPadding: number; clusterOverhead: number } {
  if (input.toolbarStyle === "pill") {
    return {
      controlSize: FLOATING_CAPSULE_PITCH,
      rowPadding: FLOATING_RAIL,
      clusterOverhead: WIDE_TOUCH_FOOTER_CLUSTER_OVERHEAD,
    };
  }
  return {
    controlSize: TOOLBAR_CONTROL_SIZES[input.sizing],
    rowPadding: input.bareRowPadding,
    clusterOverhead: 0,
  };
}

/** The sidebar footer's icon line, in row order. */
export const SIDEBAR_FOOTER_ACTIONS = [
  "add-project",
  "usage",
  "hosts",
  "schedules",
  "archived",
  "plugins",
  "help",
  "settings",
] as const;

export type SidebarFooterAction = (typeof SIDEBAR_FOOTER_ACTIONS)[number];

const SIDEBAR_FOOTER_ACTION_SET: ReadonlySet<string> = new Set(SIDEBAR_FOOTER_ACTIONS);

export function isSidebarFooterAction(action: string): action is SidebarFooterAction {
  return SIDEBAR_FOOTER_ACTION_SET.has(action);
}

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

/** The order core actions keep their place in a row too narrow for all of them. */
const KEEP_ORDER: readonly SidebarFooterAction[] = [
  "settings",
  "add-project",
  "hosts",
  "schedules",
  "archived",
  "plugins",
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
 * Computes the footer icon row's horizontal padding so its first and last glyphs sit on the
 * sidebar's outer glyph rails regardless of button box size. `rowPadding` is the symmetric
 * equivalent for `resolveSidebarFooterLayout`.
 */
export function resolveSidebarFooterPadding(input: {
  leadingGlyphStart: number;
  trailingGlyphCenterInset: number;
  glyphSize: number;
  buttonSize: number;
}): { left: number; right: number; rowPadding: number } {
  const halfButton = input.buttonSize / 2;
  const left = input.leadingGlyphStart + input.glyphSize / 2 - halfButton;
  const right = input.trailingGlyphCenterInset - halfButton;
  return { left, right, rowPadding: (left + right) / 2 };
}

function buildRowOrder<PluginAction extends string>(
  coreActions: readonly SidebarFooterAction[],
  pluginActions: readonly PluginAction[],
): (SidebarFooterAction | PluginAction)[] {
  if (pluginActions.length === 0) return [...coreActions];
  const rightClusterIndex = coreActions.findIndex(
    (action) => action === "help" || action === "settings",
  );
  if (rightClusterIndex === -1) return [...coreActions, ...pluginActions];
  return [
    ...coreActions.slice(0, rightClusterIndex),
    ...pluginActions,
    ...coreActions.slice(rightClusterIndex),
  ];
}

/**
 * Splits the footer's actions between the row and the overflow menu. Buttons keep their full size;
 * when they don't all fit, the caret takes one slot and the actions that lose their place move
 * behind it, plugin icons first (right-to-left), then Help through Add project, with Settings last.
 * Nothing is placed until the row has a measured width.
 */
export function resolveSidebarFooterLayout<PluginAction extends string = never>(input: {
  rowWidth: number;
  controlSize: number;
  rowPadding: number;
  /** Extra horizontal chrome consumed by split pill capsules and their minimum gap (0 for bare icons). */
  clusterOverhead?: number;
  actions: readonly SidebarFooterAction[];
  pluginActions?: readonly PluginAction[];
}): SidebarFooterLayout<SidebarFooterAction | PluginAction> {
  const { rowWidth, controlSize, rowPadding, clusterOverhead = 0, pluginActions = [] } = input;
  const actions = buildRowOrder(input.actions, pluginActions);
  // An unmeasured row stays empty: any guess would paint a clipped row for a frame on a narrow
  // sidebar before the real width arrives.
  if (rowWidth <= 0) {
    return { inline: [], overflow: [] };
  }
  const availablePitchWidth = rowWidth - rowPadding * 2 - clusterOverhead + MEASUREMENT_TOLERANCE;
  const slots = Math.max(0, Math.floor(availablePitchWidth / Math.max(controlSize, 1)));
  if (slots >= actions.length) {
    return { inline: actions, overflow: [] };
  }
  const inlineCount = Math.max(slots - 1, 0);
  const kept = new Set(
    ([...KEEP_ORDER, ...pluginActions] as const)
      .filter((action) => actions.includes(action))
      .slice(0, inlineCount),
  );
  return {
    inline: actions.filter((action) => kept.has(action)),
    overflow: actions.filter((action) => !kept.has(action)),
  };
}
