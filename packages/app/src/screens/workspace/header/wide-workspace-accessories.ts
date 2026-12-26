import type { WideSidebarMenuToggleSlot } from "@/components/headers/sidebar-menu-toggle";
import {
  FLOATING_CAPSULE_PITCH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";
import type { ToolbarStyle } from "@/components/ui/toolbar-chrome-model";
import {
  PLUGIN_HEADER_BUTTON_MAX_WIDTH,
  resolvePluginHeaderButtonLimit,
} from "@/plugins/buttons/layout";

/** Minimum title + project width preserved before wide touch folds labelled accessories into More. */
export const MIN_WIDE_TOUCH_TITLE_WIDTH = 140;

const HEADER_CONTROL_WIDTH = 32;
const INLINE_CONTROL_GAP = 8;
/** Scripts (~50) + gap (8) + Commit split button (~122). */
const CORE_ACCESSORIES_BUDGET = 180;
/**
 * Floor budget for the standard single-plugin + Scripts + Commit header (~102 + 8 + 180 = 290pt),
 * so narrow wide-touch rows (514pt iPad portrait, 509pt Duo portrait) collapse consistently even
 * before plugin buttons load.
 */
const BASE_ACCESSORIES_BUDGET = 290;
/** Extra width reserved when web-only `Open in editor` is available on tablet browsers. */
const OPEN_IN_EDITOR_BUDGET = 64;
const CAPSULE_END_ALLOWANCE = FLOATING_CONTROL_SIZE - FLOATING_CAPSULE_PITCH;

export interface WideWorkspaceAccessoriesFitInput {
  readonly toolbarStyle: ToolbarStyle;
  readonly centerWidth: number;
  readonly windowWidth: number;
  readonly topRightObstructionWidth: number;
  readonly leadingSlot: WideSidebarMenuToggleSlot;
  readonly actionsInVerticalBar: boolean;
  readonly pluginButtonCount?: number;
  readonly hasHostNotice?: boolean;
  readonly hasOpenInEditor?: boolean;
}

function resolveLeadingSlotWidth(slot: WideSidebarMenuToggleSlot): number {
  if (slot === "button") return FLOATING_CONTROL_SIZE + FLOATING_GAP;
  if (slot === "placeholder") return HEADER_CONTROL_WIDTH + FLOATING_GAP;
  return 0;
}

function resolvePluginButtonsMaxWidth(pluginButtonCount: number, windowWidth: number): number {
  if (pluginButtonCount <= 0) return 0;
  const limit = resolvePluginHeaderButtonLimit(false, windowWidth);
  const visibleCount = Math.min(pluginButtonCount, limit);
  const hasOverflow = pluginButtonCount > limit;
  const visibleWidth =
    visibleCount * PLUGIN_HEADER_BUTTON_MAX_WIDTH +
    Math.max(0, visibleCount - 1) * INLINE_CONTROL_GAP;
  const overflowWidth = hasOverflow ? INLINE_CONTROL_GAP + HEADER_CONTROL_WIDTH : 0;
  return visibleWidth + overflowWidth;
}

/**
 * Keeps labelled workspace accessories as 32pt inline bordered controls when usable top-row width
 * can preserve at least 140pt for title + project, and folds them into the workspace `⋯` menu
 * when narrower. Pointer desktop (`bare-icon`) never collapses accessories.
 */
export function shouldCollapseWideWorkspaceAccessories(
  input: WideWorkspaceAccessoriesFitInput,
): boolean {
  if (input.toolbarStyle === "bare-icon") {
    return false;
  }
  if (input.centerWidth <= 0) {
    return false;
  }

  const trailingInset =
    input.topRightObstructionWidth > 0 ? input.topRightObstructionWidth : FLOATING_RAIL;
  const usableRowWidth = input.centerWidth - FLOATING_RAIL - trailingInset;
  const leadingWidth = resolveLeadingSlotWidth(input.leadingSlot);

  let trailingCapsuleWidth = 0;
  if (!input.actionsInVerticalBar) {
    const iconCount = input.hasHostNotice ? 3 : 2;
    trailingCapsuleWidth =
      CAPSULE_END_ALLOWANCE + iconCount * FLOATING_CAPSULE_PITCH + FLOATING_GAP;
  }

  const pluginButtonsWidth = resolvePluginButtonsMaxWidth(
    input.pluginButtonCount ?? 0,
    input.windowWidth,
  );
  const actualAccessoriesWidth =
    (pluginButtonsWidth > 0 ? pluginButtonsWidth + INLINE_CONTROL_GAP : 0) +
    CORE_ACCESSORIES_BUDGET;
  const accessoriesReserve =
    Math.max(BASE_ACCESSORIES_BUDGET, actualAccessoriesWidth) +
    (input.hasOpenInEditor ? OPEN_IN_EDITOR_BUDGET : 0) +
    FLOATING_GAP;
  const remainingTitleWidth =
    usableRowWidth - leadingWidth - trailingCapsuleWidth - accessoriesReserve;

  return remainingTitleWidth < MIN_WIDE_TOUCH_TITLE_WIDTH;
}
