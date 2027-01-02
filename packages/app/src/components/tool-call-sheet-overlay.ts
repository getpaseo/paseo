import { createContext, useContext, useEffect, useRef } from "react";

export type RegisterToolCallSheetNestedOverlay = (close: () => void) => () => void;

export const ToolCallSheetNestedOverlayContext =
  createContext<RegisterToolCallSheetNestedOverlay | null>(null);

/**
 * Coordinates a nested modal/lightbox opened inside `ToolCallSheet` so Back, Escape, and
 * `useDismissibleOverlay` dismiss the nested overlay first and return to the sheet.
 */
export function useToolCallSheetNestedOverlay(input: { open: boolean; onClose: () => void }): void {
  const { open, onClose } = input;
  const register = useContext(ToolCallSheetNestedOverlayContext);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!register || !open) {
      return;
    }
    return register(() => closeRef.current());
  }, [open, register]);
}
