import type { ReactElement } from "react";

export type ResizeDragCursor = "col-resize" | "row-resize";

export interface DragCursorProps {
  dragging: boolean;
  cursor: ResizeDragCursor;
}

export function DragCursor(_props: DragCursorProps): ReactElement | null {
  return null;
}
