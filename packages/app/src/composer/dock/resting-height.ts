import {
  resolveLayoutValue,
  TOOLBAR_CONTROL_HEIGHT,
  type LayoutValue,
} from "@/components/ui/control-geometry";
import { composerMinInputHeight } from "@/constants/presentation";
import { SPACING } from "@/styles/theme";
import {
  COMPOSER_BORDER_WIDTH,
  COMPOSER_PADDING_BOTTOM,
  COMPOSER_PADDING_TOP,
  COMPOSER_ROW_GAP,
} from "../input/toolbar-rails";
import { resolveComposerBottomPlacement } from "./internal/capacity";

// Native is touch-sized at every width, so the compact value is the value.
const native = (value: LayoutValue) => resolveLayoutValue(value, { compactLayout: true });

/** Where the native dock places its composer above the window bottom. */
export function resolveDockBottomPlacement(safeAreaBottom: number) {
  return resolveComposerBottomPlacement({ safeAreaBottom, contentSpacing: SPACING[4] });
}

/**
 * The height the native dock takes below its content before anything has been measured: an empty
 * composer (the input box's border, padding, one line, gap and toolbar) and the space under it.
 */
export function estimateRestingDockHeight(safeAreaBottom: number): number {
  const inputBox =
    COMPOSER_BORDER_WIDTH * 2 +
    native(COMPOSER_PADDING_TOP) +
    composerMinInputHeight +
    COMPOSER_ROW_GAP +
    native(TOOLBAR_CONTROL_HEIGHT) +
    native(COMPOSER_PADDING_BOTTOM);
  return inputBox + resolveDockBottomPlacement(safeAreaBottom).restingPadding;
}
