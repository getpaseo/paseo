import {
  FLOATING_CAPSULE_PITCH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";
import type { ToolbarStyle } from "@/components/ui/toolbar-chrome-model";

/** Minimum title + project width preserved before wide touch folds labelled accessories into More. */
export const MIN_WIDE_TOUCH_TITLE_WIDTH = 140;

/**
 * Combined width of wide touch 32pt inline accessories (`Preview` ~102 + `Scripts` ~50 +
 * `Commit` ~122 + 16pt gaps = 290pt), measured on iPad Pro 11" and unfolded iPhone Duo.
 */
const BASE_ACCESSORIES_BUDGET = 290;
/** Extra width reserved when web-only `Open in editor` is available on tablet browsers. */
const OPEN_IN_EDITOR_BUDGET = 64;
const CAPSULE_END_ALLOWANCE = FLOATING_CONTROL_SIZE - FLOATING_CAPSULE_PITCH;

export interface WideWorkspaceAccessoriesFitInput {
  readonly toolbarStyle: ToolbarStyle;
  readonly centerWidth: number;
  readonly topRightObstructionWidth: number;
  readonly leadingPillVisible: boolean;
  readonly actionsInVerticalBar: boolean;
  readonly hasHostNotice?: boolean;
  readonly hasOpenInEditor?: boolean;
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
  const leadingWidth = input.leadingPillVisible ? FLOATING_CONTROL_SIZE + FLOATING_GAP : 0;

  let trailingCapsuleWidth = 0;
  if (!input.actionsInVerticalBar) {
    const iconCount = input.hasHostNotice ? 3 : 2;
    trailingCapsuleWidth =
      CAPSULE_END_ALLOWANCE + iconCount * FLOATING_CAPSULE_PITCH + FLOATING_GAP;
  }

  const accessoriesReserve =
    BASE_ACCESSORIES_BUDGET + (input.hasOpenInEditor ? OPEN_IN_EDITOR_BUDGET : 0) + FLOATING_GAP;
  const remainingTitleWidth =
    usableRowWidth - leadingWidth - trailingCapsuleWidth - accessoriesReserve;

  return remainingTitleWidth < MIN_WIDE_TOUCH_TITLE_WIDTH;
}
