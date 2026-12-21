import {
  resolveLayoutValue,
  TOOLBAR_CONTROL_HEIGHT,
  type LayoutValue,
} from "@/components/ui/control-geometry";
import { composerMinInputHeight } from "@/constants/presentation";
import { BORDER_WIDTH, SPACING } from "@/styles/theme";
import { COMPOSER_PADDING_BOTTOM, COMPOSER_PADDING_TOP } from "../input/toolbar-rails";
import { resolveComposerBottomPlacement } from "./internal/capacity";

// Native is touch-sized at every width, so the compact value is the value.
const native = (value: LayoutValue) => resolveLayoutValue(value, { compactLayout: true });

/**
 * The height the native dock takes below its content before anything has been measured: an empty
 * composer (the input box's border, padding, one line, gap and toolbar) and the space under it.
 */
export function estimateRestingDockHeight(safeAreaBottom: number): number {
  const inputBox =
    BORDER_WIDTH[1] * 2 +
    native(COMPOSER_PADDING_TOP) +
    composerMinInputHeight +
    SPACING[3] +
    native(TOOLBAR_CONTROL_HEIGHT) +
    native(COMPOSER_PADDING_BOTTOM);
  const { restingPadding } = resolveComposerBottomPlacement({
    safeAreaBottom,
    contentSpacing: SPACING[4],
  });
  return inputBox + restingPadding;
}
