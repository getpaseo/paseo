import { isRestoringOverlayFocus } from "@/keyboard";
import { focusCameFromKeyboard } from "./focus-origin";

/**
 * GPUI attaches `focusVisible` onto each focus event's `nativeEvent`. Tooltips open on
 * keyboard-driven focus and ignore pointer clicks or overlay focus restoration.
 */
export function shouldOpenTooltipOnFocus(event: unknown, _openOnPress: boolean): boolean {
  return !isRestoringOverlayFocus() && focusCameFromKeyboard(event);
}
