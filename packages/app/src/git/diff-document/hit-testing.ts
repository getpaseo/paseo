import { pinnedHeaderTop } from "./header-layout";
import { fileAtDocumentOffset, fragmentWidthForRange } from "./model";
import type {
  DiffCell,
  DiffCharacterPosition,
  DiffDocumentModel,
  DiffFileSection,
  DiffFragment,
  DiffHit,
  DiffSelection,
} from "./types";

const CODE_LEFT_PADDING = 8;

export function hitTestDiffDocument(input: {
  model: DiffDocumentModel;
  x: number;
  documentY: number;
  horizontalOffset: number;
  /** Set when the current file header is pinned to the viewport top, as on web. */
  scrollTop?: number;
}): DiffHit | null {
  if (input.scrollTop !== undefined) {
    const pinned = pinnedHeaderFileAt(input.model.files, input.scrollTop, input.documentY);
    if (pinned) return { kind: "header", path: pinned.path };
  }
  const file = fileAtDocumentOffset(input.model.files, input.documentY);
  if (!file) return null;
  if (input.documentY < file.bodyTop) return { kind: "header", path: file.path };
  const row = rowAtOffset(input.model.rows, file.rowStart, file.rowEnd, input.documentY);
  if (!row || row.kind !== "line") return null;
  const textHeight = row.height - row.reviewHeight;
  if (input.documentY >= row.top + textHeight) return null;
  const columnCount = row.cells.length;
  const columnWidth = input.model.viewportWidth / columnCount;
  const cellIndex = Math.min(columnCount - 1, Math.max(0, Math.floor(input.x / columnWidth)));
  const cell = row.cells[cellIndex];
  if (!cell) return null;
  const localX = input.x - cellIndex * columnWidth;
  const contentX = Math.max(
    0,
    localX - file.gutterWidth - CODE_LEFT_PADDING + input.horizontalOffset,
  );
  const textY = input.documentY - row.top;
  const point = { cell, x: contentX, y: textY, lineHeight: input.model.lineHeight };
  return {
    kind: "cell",
    target: cell.reviewTarget,
    position: {
      fileIndex: file.fileIndex,
      rowIndex: row.index,
      cellIndex,
      side: cell.reviewTarget?.side ?? (cellIndex === 0 ? "old" : "new"),
      sourceOffset: characterOffsetAtPoint(point),
    },
    graphemeOffset: graphemeOffsetAtPoint(point),
  };
}

// The active pinned header stays on top at the viewport top while incoming headers slide
// underneath it, so points inside the pinned header always hit the pinned file.
function pinnedHeaderFileAt(
  files: readonly DiffFileSection[],
  scrollTop: number,
  documentY: number,
): DiffFileSection | null {
  const file = fileAtDocumentOffset(files, scrollTop);
  if (!file) return null;
  const headerTop = pinnedHeaderTop(file, scrollTop);
  return documentY >= headerTop && documentY < headerTop + file.headerHeight ? file : null;
}

export function characterOffsetAtPoint(input: {
  cell: DiffCell;
  x: number;
  y: number;
  lineHeight: number;
}): number {
  const fragment = fragmentAtPoint(input);
  if (!fragment) return 0;
  let width = 0;
  for (const grapheme of fragment.graphemes) {
    if (input.x <= width + grapheme.width / 2) return grapheme.start;
    width += grapheme.width;
  }
  return fragment.end;
}

/** The grapheme under the pointer, unlike `characterOffsetAtPoint`, which snaps to the nearest caret. */
export function graphemeOffsetAtPoint(input: {
  cell: DiffCell;
  x: number;
  y: number;
  lineHeight: number;
}): number {
  const fragment = fragmentAtPoint(input);
  if (!fragment) return 0;
  let width = 0;
  for (const grapheme of fragment.graphemes) {
    if (input.x < width + grapheme.width) return grapheme.start;
    width += grapheme.width;
  }
  const lastGrapheme = fragment.graphemes.at(-1);
  return lastGrapheme ? lastGrapheme.start : fragment.start;
}

function fragmentAtPoint(input: {
  cell: DiffCell;
  y: number;
  lineHeight: number;
}): DiffFragment | null {
  const fragmentIndex = Math.min(
    input.cell.fragments.length - 1,
    Math.max(0, Math.floor(input.y / input.lineHeight)),
  );
  return input.cell.fragments[fragmentIndex] ?? null;
}

function rowAtOffset(
  rows: readonly DiffDocumentModel["rows"][number][],
  start: number,
  end: number,
  documentY: number,
): DiffDocumentModel["rows"][number] | null {
  let low = start;
  let high = end;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const row = rows[middle];
    if (row && row.top + row.height <= documentY) low = middle + 1;
    else high = middle;
  }
  const row = rows[low];
  return row && row.top <= documentY && documentY < row.top + row.height ? row : null;
}

export function orderedSelection(selection: DiffSelection): {
  start: DiffCharacterPosition;
  end: DiffCharacterPosition;
} {
  return comparePosition(selection.anchor, selection.focus) <= 0
    ? { start: selection.anchor, end: selection.focus }
    : { start: selection.focus, end: selection.anchor };
}

export function selectedSourceText(model: DiffDocumentModel, selection: DiffSelection): string {
  return selectedCellRanges(model, selection)
    .map(({ cell, start, end }) => cell.content.slice(start, end))
    .join("\n");
}

export function selectCellSource(
  model: DiffDocumentModel,
  position: DiffCharacterPosition,
): DiffSelection {
  const row = model.rows[position.rowIndex];
  const cell = row?.kind === "line" ? row.cells[position.cellIndex] : null;
  const end = cell?.content.length ?? position.sourceOffset;
  return {
    anchor: { ...position, sourceOffset: 0 },
    focus: { ...position, sourceOffset: end },
  };
}

export function selectAllSource(
  model: DiffDocumentModel,
  preferredPosition?: DiffCharacterPosition,
): DiffSelection | null {
  let first: DiffCharacterPosition | null = null;
  let last: DiffCharacterPosition | null = null;
  const preferredRow = preferredPosition ? model.rows[preferredPosition.rowIndex] : null;
  const preferredCell =
    preferredPosition && preferredRow?.kind === "line"
      ? preferredRow.cells[preferredPosition.cellIndex]
      : null;
  let splitCellIndex: number | null = null;
  if (model.layout === "split") {
    const hasNewSource = model.rows.some(
      (row) => row.kind === "line" && row.cells[1] && row.cells[1].type !== "header",
    );
    splitCellIndex = hasNewSource ? 1 : 0;
    if (preferredPosition && preferredCell && preferredCell.type !== "header") {
      splitCellIndex = preferredPosition.cellIndex;
    }
  }
  for (const row of model.rows) {
    if (row.kind !== "line") continue;
    row.cells.forEach((cell, cellIndex) => {
      if (!cell || (splitCellIndex !== null && cellIndex !== splitCellIndex)) return;
      const side = cell.reviewTarget?.side ?? (cellIndex === 0 ? "old" : "new");
      first ??= {
        fileIndex: row.fileIndex,
        rowIndex: row.index,
        cellIndex,
        side,
        sourceOffset: 0,
      };
      last = {
        fileIndex: row.fileIndex,
        rowIndex: row.index,
        cellIndex,
        side,
        sourceOffset: cell.content.length,
      };
    });
  }
  return first && last ? { anchor: first, focus: last } : null;
}

export function comparePosition(left: DiffCharacterPosition, right: DiffCharacterPosition): number {
  return (
    left.rowIndex - right.rowIndex ||
    left.cellIndex - right.cellIndex ||
    left.sourceOffset - right.sourceOffset
  );
}

interface SelectedCellRange {
  cell: DiffCell;
  cellIndex: number;
  rowIndex: number;
  start: number;
  end: number;
}

function selectedCellRanges(
  model: DiffDocumentModel,
  selection: DiffSelection,
  visibleRowRange?: { start: number; end: number },
): SelectedCellRange[] {
  const { start, end } = orderedSelection(selection);
  const sameSplitSide = model.layout === "split" && start.cellIndex === end.cellIndex;
  const firstRow = visibleRowRange
    ? Math.max(start.rowIndex, visibleRowRange.start)
    : start.rowIndex;
  const lastRow = visibleRowRange ? Math.min(end.rowIndex, visibleRowRange.end - 1) : end.rowIndex;
  const ranges: SelectedCellRange[] = [];
  for (let rowIndex = firstRow; rowIndex <= lastRow; rowIndex += 1) {
    const row = model.rows[rowIndex];
    if (!row || row.kind !== "line") continue;
    for (let cellIndex = 0; cellIndex < row.cells.length; cellIndex += 1) {
      const cell = row.cells[cellIndex];
      if (!cell || (sameSplitSide && cellIndex !== start.cellIndex)) continue;
      if (
        (rowIndex === start.rowIndex && cellIndex < start.cellIndex) ||
        (rowIndex === end.rowIndex && cellIndex > end.cellIndex)
      ) {
        continue;
      }
      const rangeStart =
        rowIndex === start.rowIndex && cellIndex === start.cellIndex ? start.sourceOffset : 0;
      const rangeEnd =
        rowIndex === end.rowIndex && cellIndex === end.cellIndex
          ? end.sourceOffset
          : cell.content.length;
      ranges.push({ cell, cellIndex, rowIndex, start: rangeStart, end: rangeEnd });
    }
  }
  return ranges;
}

export function selectionRectangles(input: {
  model: DiffDocumentModel;
  selection: DiffSelection;
  visibleRowRange?: { start: number; end: number };
}): SelectionRectangle[] {
  const rectangles: SelectionRectangle[] = [];
  for (const range of selectedCellRanges(input.model, input.selection, input.visibleRowRange)) {
    const row = input.model.rows[range.rowIndex];
    if (!row || row.kind !== "line") continue;
    const file = input.model.files[row.fileIndex];
    if (!file) continue;
    const columnWidth = input.model.viewportWidth / row.cells.length;
    const cell = range.cell;
    const clipX = range.cellIndex * columnWidth + file.gutterWidth + CODE_LEFT_PADDING;
    const clipWidth = columnWidth - file.gutterWidth - CODE_LEFT_PADDING;
    for (const fragment of cell.fragments) {
      const partStart = Math.max(fragment.start, range.start);
      const partEnd = Math.min(fragment.end, range.end);
      if (partEnd <= partStart) continue;
      const before =
        partStart === fragment.start
          ? 0
          : fragmentWidthForRange(fragment, fragment.start, partStart);
      const selected = fragmentWidthForRange(fragment, partStart, partEnd);
      rectangles.push({
        x: clipX + before,
        y: row.top + fragment.top,
        width: selected,
        height: input.model.lineHeight,
        fileIndex: row.fileIndex,
        clipX,
        clipWidth,
      });
    }
  }
  return rectangles;
}

interface SelectionRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
  fileIndex: number;
  clipX: number;
  clipWidth: number;
}
