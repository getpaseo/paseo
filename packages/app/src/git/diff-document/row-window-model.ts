import { rowAnchorAt, rowAnchorOffset, type RowWindowGeometry } from "./row-window";
import type { DiffScrollState, ScrollPosition } from "./types";

export interface MeasurableRow {
  /** Identifies the row's content across renders; a measured height follows it. */
  key: object;
  /** Exact for rows of fixed height, a guess for rows that wrap until they are measured. */
  estimatedHeight: number;
}

export interface WindowedFile {
  path: string;
  rows: readonly MeasurableRow[];
}

type Frame = Pick<RowWindowGeometry, "headerHeight" | "bodyBorderHeight">;

export interface RowSize {
  width: number;
  height: number;
}

interface Measurements {
  width: number;
  heights: WeakMap<object, number>;
}

// Wrapping follows the width in steps, so a resize drag does not redo it for every pixel.
const WIDTH_STEP = 16;

export function steppedWidth(width: number): number {
  return Math.floor(width / WIDTH_STEP) * WIDTH_STEP;
}

interface OnScreen {
  files: readonly WindowedFile[];
  geometry: RowWindowGeometry;
}

/**
 * Where a diff's reader is and how tall its rows are. The line at the top of the viewport stays
 * put as guessed heights are replaced by measured ones, and is what a remount resumes from.
 */
export class RowWindowModel {
  private offset: number;
  private pending: Pick<DiffScrollState, "verticalOffset" | "verticalPosition"> | null;
  private onScreen: OnScreen | null = null;
  // Wrapped heights hold for one font size at one row width. The width comes with each row's own
  // report, so it does not matter whether the viewport's new width arrives before or after.
  private readonly measured = new WeakMap<object, Measurements>();
  private readonly estimates = new WeakMap<readonly WindowedFile[], Map<object, number>>();

  constructor(saved?: DiffScrollState) {
    this.offset = saved?.verticalOffset ?? 0;
    this.pending =
      saved && saved.verticalOffset > 0
        ? { verticalOffset: saved.verticalOffset, verticalPosition: saved.verticalPosition }
        : null;
  }

  /**
   * `typography` is null when rows do not wrap, and their estimates are exact. Only reads, so a
   * render that is thrown away changes nothing.
   */
  geometry(
    typography: object | null,
    files: readonly WindowedFile[],
    frame: Frame,
  ): RowWindowGeometry {
    const heights = typography && this.measured.get(typography)?.heights;
    return {
      ...frame,
      files: files.map((file) =>
        file.rows.map((row) => heights?.get(row.key) ?? row.estimatedHeight),
      ),
    };
  }

  /** Records a mounted row's size. True when the geometry is now out of date. */
  measure(typography: object, key: object, size: RowSize): boolean {
    const width = steppedWidth(size.width);
    const previous = this.measured.get(typography);
    const current: Measurements =
      previous?.width === width ? previous : { width, heights: new WeakMap() };
    this.measured.set(typography, current);
    const known = current.heights.get(key) ?? this.estimateOf(key);
    current.heights.set(key, size.height);
    // A new width drops every height measured at the old one.
    const dropped = previous !== undefined && previous !== current;
    return dropped || known === undefined || Math.abs(known - size.height) >= 0.5;
  }

  /** Takes the geometry now on screen. Returns where to scroll to keep the top line still. */
  commit(files: readonly WindowedFile[], geometry: RowWindowGeometry): number | null {
    const previous = this.onScreen;
    this.onScreen = { files, geometry };
    // Collapsing or replacing files is the reader's own change, which scrolling does not undo.
    if (!previous || this.pending || !haveSameRows(previous.files, files)) return null;
    const anchor = rowAnchorAt(previous.geometry, this.offset);
    if (!anchor) return null;
    const moved = rowAnchorOffset(geometry, anchor) - this.offset;
    if (Math.abs(moved) < 1) return null;
    this.offset += moved;
    return this.offset;
  }

  /** Returns where to scroll to resume the saved position, once. */
  restore(): number | null {
    const saved = this.pending;
    if (!saved || !this.onScreen) return null;
    this.pending = null;
    this.offset = this.offsetOf(saved.verticalPosition) ?? saved.verticalOffset;
    return this.offset;
  }

  /** The current vertical scroll offset. */
  scrollOffset(): number {
    return this.offset;
  }

  /** Where the window of mounted rows starts when it moves in steps of `step`. */
  windowStart(step: number): number {
    return Math.floor(this.offset / step) * step;
  }

  /** Resolves a file's top offset and queues it for restore if content is not laid out yet. */
  targetFileOffset(
    path: string,
    files: readonly WindowedFile[],
    geometry: RowWindowGeometry,
    deferUntilMeasured: boolean,
  ): number | null {
    const fileIndex = files.findIndex((file) => file.path === path);
    if (fileIndex < 0) return null;
    const offset = rowAnchorOffset(geometry, { fileIndex, rowIndex: -1, into: 0 });
    this.offset = offset;
    this.pending = deferUntilMeasured
      ? { verticalOffset: offset, verticalPosition: { path, rowIndex: -1, into: 0 } }
      : null;
    return offset;
  }

  /** Records a scroll and returns the position to save with it. */
  scrolled(offset: number): ScrollPosition | undefined {
    this.offset = offset;
    this.pending = null;
    if (!this.onScreen) return undefined;
    const anchor = rowAnchorAt(this.onScreen.geometry, offset);
    const path = anchor && this.onScreen.files[anchor.fileIndex]?.path;
    return anchor && path ? { path, rowIndex: anchor.rowIndex, into: anchor.into } : undefined;
  }

  private offsetOf(position: ScrollPosition | undefined): number | null {
    if (!position || !this.onScreen) return null;
    const { files, geometry } = this.onScreen;
    const fileIndex = files.findIndex((file) => file.path === position.path);
    const file = files[fileIndex];
    if (!file || position.rowIndex >= file.rows.length) return null;
    return rowAnchorOffset(geometry, {
      fileIndex,
      rowIndex: position.rowIndex,
      into: position.into,
    });
  }

  private estimateOf(key: object): number | undefined {
    if (!this.onScreen) return undefined;
    const { files } = this.onScreen;
    let estimates = this.estimates.get(files);
    if (!estimates) {
      estimates = new Map(
        files.flatMap((file) => file.rows.map((row) => [row.key, row.estimatedHeight])),
      );
      this.estimates.set(files, estimates);
    }
    return estimates.get(key);
  }
}

function haveSameRows(left: readonly WindowedFile[], right: readonly WindowedFile[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (file, index) =>
        file.path === right[index]?.path && file.rows.length === right[index]?.rows.length,
    )
  );
}
