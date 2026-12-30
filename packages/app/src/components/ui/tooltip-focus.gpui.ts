import { isRestoringOverlayFocus } from "@/keyboard";
import { focusCameFromKeyboard } from "./focus-origin";

export function evaluateGpuiTooltipFocus(
  event: unknown,
  deps: {
    isRestoringOverlayFocus: () => boolean;
    focusCameFromKeyboard: (event: unknown) => boolean;
  },
): boolean {
  return !deps.isRestoringOverlayFocus() && deps.focusCameFromKeyboard(event);
}

/**
 * GPUI attaches `focusVisible` onto each focus event's `nativeEvent`. Tooltips open on
 * keyboard-driven focus and ignore pointer clicks or overlay focus restoration.
 */
export function shouldOpenTooltipOnFocus(event: unknown, _openOnPress: boolean): boolean {
  return evaluateGpuiTooltipFocus(event, { isRestoringOverlayFocus, focusCameFromKeyboard });
}
