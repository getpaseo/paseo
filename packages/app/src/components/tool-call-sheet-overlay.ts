import { createContext, useContext, useEffect, useRef } from "react";

export type RegisterToolCallSheetNestedOverlay = (close: () => void) => () => void;

export const ToolCallSheetNestedOverlayContext =
  createContext<RegisterToolCallSheetNestedOverlay | null>(null);

/**
 * Coordinates a nested modal/lightbox opened inside `ToolCallSheet` so Back, Escape, and
 * `useDismissibleOverlay` dismiss the nested overlay first and return to the sheet.
 */
export function useToolCallSheetNestedOverlay(open: boolean, close: () => void): void {
  const register = useContext(ToolCallSheetNestedOverlayContext);
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!register || !open) {
      return;
    }
    return register(() => closeRef.current());
  }, [open, register]);
}
