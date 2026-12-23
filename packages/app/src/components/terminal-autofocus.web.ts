import { subscribeOverlays, hasFocusManagingOverlay, getFocusedEditor } from "@/keyboard";
import { getFocusedOverlaySurface } from "@/lib/overlay-root";

function shouldDeferTerminalFocus(): boolean {
  if (hasFocusManagingOverlay() || getFocusedOverlaySurface()) return true;
  const editor = getFocusedEditor();
  return editor !== null && editor.getClientRects().length > 0;
}

export function requestTerminalAutofocus(
  requestTerminalFocus: () => void,
): (() => void) | undefined {
  function tryAutoFocus(): boolean {
    if (shouldDeferTerminalFocus()) return false;
    requestTerminalFocus();
    return true;
  }
  if (tryAutoFocus()) return undefined;

  const originalSurface = getFocusedOverlaySurface();
  let retryFrame: number | null = null;
  function stopRetrying(): void {
    document.removeEventListener("focusout", scheduleRetry);
    document.removeEventListener("focusin", handleFocusIn);
    unsubscribeOverlayChanges();
    if (retryFrame !== null) window.cancelAnimationFrame(retryFrame);
  }
  function handleFocusIn(): void {
    // A dialog can open a focus-trapping menu in a separate portal.
    if (hasFocusManagingOverlay() || originalSurface?.contains(document.activeElement)) return;
    stopRetrying();
  }
  function scheduleRetry(): void {
    if (retryFrame !== null) return;
    // Let blur, overlay teardown, and focus restoration settle before checking ownership.
    retryFrame = window.requestAnimationFrame(() => {
      retryFrame = null;
      if (tryAutoFocus()) stopRetrying();
    });
  }
  const unsubscribeOverlayChanges = subscribeOverlays(scheduleRetry);
  document.addEventListener("focusout", scheduleRetry);
  // A new focus owner outside the overlay wins over deferred workspace autofocus.
  document.addEventListener("focusin", handleFocusIn);
  return stopRetrying;
}
