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
  // Measured heights belong to one way of laying lines out, such as one font size.
  private readonly measured = new WeakMap<object, WeakMap<object, number>>();
  private readonly estimates = new WeakMap<readonly WindowedFile[], Map<object, number>>();

  constructor(saved?: DiffScrollState) {
    this.offset = saved?.verticalOffset ?? 0;
    this.pending =
      saved && saved.verticalOffset > 0
        ? { verticalOffset: saved.verticalOffset, verticalPosition: saved.verticalPosition }
        : null;
  }

  /** Only reads, so a render that is thrown away changes nothing. */
  geometry(layout: object, files: readonly WindowedFile[], frame: Frame): RowWindowGeometry {
    const heights = this.measured.get(layout);
    return {
      ...frame,
      files: files.map((file) =>
        file.rows.map((row) => heights?.get(row.key) ?? row.estimatedHeight),
      ),
    };
  }

  /** Records a mounted row's height. True when the geometry is now out of date. */
  measure(layout: object, key: object, height: number): boolean {
    let heights = this.measured.get(layout);
    if (!heights) {
      heights = new WeakMap();
      this.measured.set(layout, heights);
    }
    const known = heights.get(key) ?? this.estimateOf(key);
    heights.set(key, height);
    return known === undefined || Math.abs(known - height) >= 0.5;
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
