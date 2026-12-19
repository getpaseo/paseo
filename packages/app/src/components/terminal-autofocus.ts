import { hasFocusManagingOverlay, hasFocusedTextInput, isEditableElement } from "@/keyboard";
import { hasFocusInOverlayRoot } from "@/lib/overlay-root";

export function shouldDeferTerminalFocus(): boolean {
  if (hasFocusManagingOverlay() || hasFocusInOverlayRoot()) return true;
  const active = document.activeElement;
  return (
    active !== null &&
    isEditableElement(active) &&
    hasFocusedTextInput() &&
    active.getClientRects().length > 0
  );
}
