import {
  CHAT_OUTLINE_LIST_PADDING_Y,
  CHAT_OUTLINE_LIST_ROW_HEIGHT,
  CHAT_OUTLINE_LIST_VISIBLE_ROWS,
} from "../geometry";
import { computeOutlineListVirtualSlice } from "../model";

// A viewport of rows either side, so a fast scroll inside the list reaches rows that are there.
const SCROLL_OVERSCAN = CHAT_OUTLINE_LIST_VISIBLE_ROWS;
// The rows in view and one past each edge. That fills the frame a scroll lands in, whose overscan
// follows with `scrollTop`, and it gives Tab a next row to go to.
const VIEW_OVERSCAN = 1;

export interface RenderedRow {
  index: number;
  /**
   * Whether Tab reaches it. Tab enters the list where the reader is looking, never at a row out of
   * view, and never at one the list is scrolling away from, which would go away with the focus.
   */
  takesFocus: boolean;
}

/**
 * The rows to render, in reading order. While the list is told to scroll, both the place it is at
 * and the place it is going to are rendered, so neither the frame before the scroll nor the frame
 * after it has a gap. The focused row is always rendered, because removing it would drop focus.
 */
export function resolveRenderedRows(input: {
  scrollTop: number;
  destinationTop: number | null;
  focusedRow: number | null;
  viewportHeight: number;
  rowCount: number;
}): RenderedRow[] {
  const { scrollTop, destinationTop, focusedRow, viewportHeight, rowCount: itemCount } = input;
  const sliceAt = (top: number, overscan: number) =>
    computeOutlineListVirtualSlice({ scrollTop: top, viewportHeight, itemCount, overscan });
  const mounted = sliceAt(scrollTop, SCROLL_OVERSCAN);
  const inView = sliceAt(destinationTop ?? scrollTop, VIEW_OVERSCAN);

  const rows = new Set<number>(focusedRow === null ? [] : [focusedRow]);
  for (const { startIndex, endIndex } of [mounted, inView]) {
    for (let row = startIndex; row < endIndex; row += 1) rows.add(row);
  }
  return [...rows]
    .sort((left, right) => left - right)
    .map((index) => ({
      index,
      takesFocus: index === focusedRow || (index >= inView.startIndex && index < inView.endIndex),
    }));
}

/** The nearest scroll offset that shows the whole row, with the list's padding around it. */
export function resolveRevealTop(input: {
  index: number;
  scrollTop: number;
  viewportHeight: number;
}): number {
  const { index, scrollTop, viewportHeight } = input;
  const rowTop = index * CHAT_OUTLINE_LIST_ROW_HEIGHT;
  const rowBottom = rowTop + CHAT_OUTLINE_LIST_ROW_HEIGHT + CHAT_OUTLINE_LIST_PADDING_Y * 2;
  return Math.max(rowBottom - viewportHeight, Math.min(rowTop, scrollTop));
}
