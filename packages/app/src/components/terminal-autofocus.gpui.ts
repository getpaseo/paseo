// oxlint-disable-next-line no-restricted-imports -- Reads which input has focus; it renders none.
import { TextInput } from "react-native";
import { hasFocusManagingOverlay, subscribeOverlays } from "@/keyboard";

export interface TerminalAutofocusSources {
  /** Whether a dialog, menu or Command Center holds focus. */
  hasFocusManagingOverlay(): boolean;
  /** Whether the user is in a text input they can see, such as the composer. */
  isEditorFocused(): boolean;
  subscribeOverlays(changed: () => void): () => void;
  /** Runs `run` after focus has settled. Returns a cancel function. */
  nextFrame(run: () => void): () => void;
}

/** Takes focus now, or once overlays that own it have closed. */
export function createTerminalAutofocus(sources: TerminalAutofocusSources) {
  return function requestTerminalAutofocus(
    requestTerminalFocus: () => void,
  ): (() => void) | undefined {
    function tryAutofocus(): boolean {
      if (sources.hasFocusManagingOverlay() || sources.isEditorFocused()) return false;
      requestTerminalFocus();
      return true;
    }
    if (tryAutofocus()) return undefined;

    let cancelRetry: (() => void) | null = null;
    const unsubscribe = sources.subscribeOverlays(() => {
      cancelRetry?.();
      // An overlay gives focus back to where it was after it closes.
      cancelRetry = sources.nextFrame(() => {
        if (tryAutofocus()) stop();
      });
    });
    function stop(): void {
      cancelRetry?.();
      unsubscribe();
    }
    return stop;
  };
}

function isEditorFocused(): boolean {
  const input = TextInput.State.currentlyFocusedInput();
  if (!input) return false;
  // A retained tab that is hidden keeps its input focused, with no size. Fabric measures at once.
  let visible = true;
  input.measureInWindow((_x, _y, width, height) => {
    visible = width > 0 && height > 0;
  });
  return visible;
}

export const requestTerminalAutofocus = createTerminalAutofocus({
  hasFocusManagingOverlay,
  isEditorFocused,
  subscribeOverlays,
  nextFrame: (run) => {
    const frame = requestAnimationFrame(run);
    return () => cancelAnimationFrame(frame);
  },
});
