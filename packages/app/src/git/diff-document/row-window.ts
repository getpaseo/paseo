import { stickyHeaderOffsetY } from "./header-layout";

/**
 * Vertical windowing for a diff laid out as ordinary views: which files and rows to mount, and how
 * much empty space stands in for the rest. A document is a list of files, each a header followed by
 * the rows of its body. A collapsed file has no rows.
 */
export interface RowWindowGeometry {
  headerHeight: number;
  /** Space a non-empty body takes besides its rows, such as its top border. */
  bodyBorderHeight: number;
  files: ReadonlyArray<readonly number[]>;
}

export interface FileRowWindow {
  fileIndex: number;
  /** Mounted rows are `rowStart` up to, not including, `rowEnd`. */
  rowStart: number;
  rowEnd: number;
  /** Height of the rows above and below the mounted ones. */
  before: number;
  after: number;
}

export interface RowWindow {
  /** Height of the files above and below the mounted ones. */
  leading: number;
  trailing: number;
  files: FileRowWindow[];
}

export interface RowAnchor {
  fileIndex: number;
  /** -1 anchors to the file's header. */
  rowIndex: number;
  /** How far below the row, or the header, the anchored offset sits. */
  into: number;
}

export interface StickyFileHeader {
  fileIndex: number;
  /** Vertical offset from the viewport's top edge: 0 while pinned, negative while pushed out. */
  offsetY: number;
}

export interface RowLocation {
  anchor: RowAnchor | null;
  sticky: StickyFileHeader | null;
}

function sum(heights: readonly number[], start: number, end: number): number {
  let total = 0;
  for (let index = start; index < end; index += 1) total += heights[index] ?? 0;
  return total;
}

function fileHeight(geometry: RowWindowGeometry, rows: readonly number[]): number {
  if (rows.length === 0) return geometry.headerHeight;
  return geometry.headerHeight + geometry.bodyBorderHeight + sum(rows, 0, rows.length);
}

function windowFileRows(input: {
  fileIndex: number;
  rows: readonly number[];
  bodyTop: number;
  top: number;
  bottom: number;
}): FileRowWindow {
  const { rows, top, bottom } = input;
  let rowTop = input.bodyTop;
  let rowStart = 0;
  while (rowStart < rows.length && rowTop + (rows[rowStart] ?? 0) <= top) {
    rowTop += rows[rowStart] ?? 0;
    rowStart += 1;
  }
  const before = rowTop - input.bodyTop;
  let rowEnd = rowStart;
  while (rowEnd < rows.length && rowTop < bottom) {
    rowTop += rows[rowEnd] ?? 0;
    rowEnd += 1;
  }
  return {
    fileIndex: input.fileIndex,
    rowStart,
    rowEnd,
    before,
    after: sum(rows, rowEnd, rows.length),
  };
}

/** Mounts what falls between `offset - overscan` and `offset + length + overscan`. */
export function resolveRowWindow(
  geometry: RowWindowGeometry,
  view: { offset: number; length: number; overscan: number },
): RowWindow {
  const heights = geometry.files.map((rows) => fileHeight(geometry, rows));
  const total = sum(heights, 0, heights.length);
  // A scroll offset can outlive the content it pointed into, for example when a file collapses.
  const offset = Math.max(0, Math.min(view.offset, total - view.length));
  const top = offset - view.overscan;
  const bottom = offset + view.length + view.overscan;
  const files: FileRowWindow[] = [];
  let leading = 0;
  let trailing = 0;
  let fileTop = 0;
  geometry.files.forEach((rows, fileIndex) => {
    const height = heights[fileIndex] ?? 0;
    if (fileTop + height <= top) {
      leading += height;
    } else if (fileTop >= bottom) {
      trailing += height;
    } else {
      const bodyTop = fileTop + geometry.headerHeight + geometry.bodyBorderHeight;
      files.push(windowFileRows({ fileIndex, rows, bodyTop, top, bottom }));
    }
    fileTop += height;
  });
  return { leading, trailing, files };
}

/** Finds the row anchor and sticky file header at `offset` in a single pass over the files. */
export function locateRowAt(geometry: RowWindowGeometry, offset: number): RowLocation {
  let fileTop = 0;
  for (const [fileIndex, rows] of geometry.files.entries()) {
    const height = fileHeight(geometry, rows);
    const fileBottom = fileTop + height;
    if (fileBottom > offset) {
      // Only stick once the inline header has passed the viewport top, and only over a body.
      const sticky =
        offset > fileTop && rows.length > 0 && geometry.headerHeight > 0
          ? {
              fileIndex,
              offsetY: stickyHeaderOffsetY({
                fileBottom,
                scrollOffset: offset,
                headerHeight: geometry.headerHeight,
              }),
            }
          : null;
      let rowTop = fileTop + geometry.headerHeight + geometry.bodyBorderHeight;
      if (offset < rowTop) {
        return { anchor: { fileIndex, rowIndex: -1, into: offset - fileTop }, sticky };
      }
      for (const [rowIndex, rowHeight] of rows.entries()) {
        if (rowTop + rowHeight > offset) {
          return { anchor: { fileIndex, rowIndex, into: offset - rowTop }, sticky };
        }
        rowTop += rowHeight;
      }
      return { anchor: null, sticky };
    }
    fileTop = fileBottom;
  }
  return { anchor: null, sticky: null };
}

/** The row or header at a scroll offset, or null past the end of the document. */
export function rowAnchorAt(geometry: RowWindowGeometry, offset: number): RowAnchor | null {
  return locateRowAt(geometry, offset).anchor;
}

/** The scroll offset that puts an anchor back where it was. */
export function rowAnchorOffset(geometry: RowWindowGeometry, anchor: RowAnchor): number {
  let fileTop = 0;
  for (let index = 0; index < anchor.fileIndex; index += 1) {
    fileTop += fileHeight(geometry, geometry.files[index] ?? []);
  }
  if (anchor.rowIndex < 0) return fileTop + anchor.into;
  const rows = geometry.files[anchor.fileIndex] ?? [];
  const bodyTop = fileTop + geometry.headerHeight + geometry.bodyBorderHeight;
  return bodyTop + sum(rows, 0, anchor.rowIndex) + anchor.into;
}

/** The file header pinned at the top of the viewport, or null when none is sticking. */
export function resolveStickyFileHeader(
  geometry: RowWindowGeometry,
  scrollOffset: number,
): StickyFileHeader | null {
  if (scrollOffset <= 0) return null;
  return locateRowAt(geometry, scrollOffset).sticky;
}

export function stickyHeadersEqual(
  left: StickyFileHeader | null,
  right: StickyFileHeader | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.fileIndex === right.fileIndex && Math.round(left.offsetY) === Math.round(right.offsetY)
  );
}
