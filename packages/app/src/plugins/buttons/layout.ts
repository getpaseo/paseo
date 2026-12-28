import { HEADER_CONTROL_HEIGHT, resolveLayoutValue } from "@/components/ui/control-geometry";

/** Maximum width of a single inline plugin button in the workspace header. */
export const PLUGIN_HEADER_BUTTON_MAX_WIDTH = 160;
/** Horizontal gap between inline plugin header buttons on wide layouts (`theme.spacing[2]`). */
export const PLUGIN_HEADER_WIDE_GAP = 8;
/** Window width threshold above which `PluginHeaderButtons` displays up to 3 inline buttons. */
export const PLUGIN_HEADER_WIDE_LIMIT_THRESHOLD = 1100;
const TOUCH_OVERFLOW_BUTTON_WIDTH = resolveLayoutValue(HEADER_CONTROL_HEIGHT, {
  compactLayout: true,
});

export function resolvePluginHeaderButtonLimit(compact: boolean, windowWidth: number): number {
  return compact || windowWidth < PLUGIN_HEADER_WIDE_LIMIT_THRESHOLD ? 1 : 3;
}

/** Partitions workspace header plugin buttons into inline buttons and overflow menu items. */
export function partitionPluginHeaderButtons<T>(
  entries: readonly T[],
  compact: boolean,
  windowWidth: number,
): { visible: readonly T[]; overflow: readonly T[] } {
  const limit = resolvePluginHeaderButtonLimit(compact, windowWidth);
  return {
    visible: entries.slice(0, limit),
    overflow: entries.slice(limit),
  };
}

/**
 * Worst-case inline width of `PluginHeaderButtons` on a wide layout given the active button count
 * and window width, derived from the same partition, cap, gap, and overflow trigger size as the view.
 */
export function measureWidePluginHeaderButtonsMaxWidth(
  buttonCount: number,
  windowWidth: number,
): number {
  if (buttonCount <= 0) return 0;
  const limit = resolvePluginHeaderButtonLimit(false, windowWidth);
  const visibleCount = Math.min(buttonCount, limit);
  const hasOverflow = buttonCount > limit;
  const visibleWidth =
    visibleCount * PLUGIN_HEADER_BUTTON_MAX_WIDTH +
    Math.max(0, visibleCount - 1) * PLUGIN_HEADER_WIDE_GAP;
  const overflowWidth = hasOverflow ? PLUGIN_HEADER_WIDE_GAP + TOUCH_OVERFLOW_BUTTON_WIDTH : 0;
  return visibleWidth + overflowWidth;
}
