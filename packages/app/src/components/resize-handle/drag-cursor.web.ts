import { useEffect, type ReactElement } from "react";
import type { DragCursorProps } from "./drag-cursor";

export type { DragCursorProps, ResizeDragCursor } from "./drag-cursor";

/** The page keeps the resize cursor for the whole drag, however far the pointer outruns the handle. */
export function DragCursor({ dragging, cursor }: DragCursorProps): ReactElement | null {
  useEffect(() => {
    if (!dragging) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = cursor;
    return () => {
      document.body.style.cursor = previous;
    };
  }, [cursor, dragging]);
  return null;
}
