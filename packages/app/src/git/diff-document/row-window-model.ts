import {
  locateRowAt,
  resolveStickyFileIndex,
  rowAnchorAt,
  rowAnchorOffset,
  type RowWindowGeometry,
} from "./row-window";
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

export interface ScrollStateUpdate {
  offset: number;
  position: ScrollPosition | undefined;
  stickyFileIndex: number | null;
}

export type FocusFileResult =
  | { kind: "missing" }
  | { kind: "queued" }
  | { kind: "scroll"; update: ScrollStateUpdate };

export type CommitResult =
  | { kind: "scroll"; update: ScrollStateUpdate }
  | { kind: "sticky"; stickyFileIndex: number | null };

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
  private scrollReady = false;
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

  /**
   * Takes the geometry now on screen and whether the scroll view can apply pending positions.
   * Returns a scroll update when restoring a pending position or keeping the top line still, plus
   * the sticky header for the committed state.
   */
  commit(
    files: readonly WindowedFile[],
    geometry: RowWindowGeometry,
    scrollReady: boolean,
  ): CommitResult {
    const previous = this.onScreen;
    this.onScreen = { files, geometry };
    this.scrollReady = scrollReady;
    const restored = this.consumePending();
    if (restored) return { kind: "scroll", update: restored };
    // Collapsing or replacing files is the reader's own change, which scrolling does not undo.
    if (previous && !this.pending && haveSameRows(previous.files, files)) {
      const anchor = rowAnchorAt(previous.geometry, this.offset);
      if (anchor) {
        const moved = rowAnchorOffset(geometry, anchor) - this.offset;
        if (Math.abs(moved) >= 1) {
          this.offset += moved;
          return { kind: "scroll", update: this.describeOffset(this.offset) };
        }
      }
    }
    return { kind: "sticky", stickyFileIndex: this.stickyFileIndex() };
  }

  /** Updates whether the scroll view is measured enough to apply a queued restore or focus. */
  setScrollReady(ready: boolean): ScrollStateUpdate | null {
    this.scrollReady = ready;
    return this.consumePending();
  }

  /**
   * Jumps to a file's header using committed geometry, or queues the target until the scroll view
   * is measured so wrapped layouts never scroll to an unmeasured estimate.
   */
  focusFile(path: string): FocusFileResult {
    const position: ScrollPosition = { path, rowIndex: -1, into: 0 };
    const offset = this.offsetOf(position);
    if (offset === null) return { kind: "missing" };
    this.offset = offset;
    if (!this.scrollReady) {
      this.pending = { verticalOffset: offset, verticalPosition: position };
      return { kind: "queued" };
    }
    this.pending = null;
    return {
      kind: "scroll",
      update: { offset, position, stickyFileIndex: this.stickyFileIndex() },
    };
  }

  /** Where the window of mounted rows starts when it moves in steps of `step`. */
  windowStart(step: number): number {
    return Math.floor(this.offset / step) * step;
  }

  /** Records a user scroll and derives both its saved position and sticky header in one pass. */
  scrolled(offset: number): ScrollStateUpdate {
    this.offset = offset;
    this.pending = null;
    return this.describeOffset(offset);
  }

  private consumePending(): ScrollStateUpdate | null {
    if (!this.scrollReady || !this.pending || !this.onScreen) return null;
    const saved = this.pending;
    this.pending = null;
    this.offset = this.offsetOf(saved.verticalPosition) ?? saved.verticalOffset;
    return this.describeOffset(this.offset);
  }

  private describeOffset(offset: number): ScrollStateUpdate {
    if (!this.onScreen) return { offset, position: undefined, stickyFileIndex: null };
    const { anchor, stickyFileIndex } = locateRowAt(this.onScreen.geometry, offset);
    const path = anchor && this.onScreen.files[anchor.fileIndex]?.path;
    const position =
      anchor && path ? { path, rowIndex: anchor.rowIndex, into: anchor.into } : undefined;
    return { offset, position, stickyFileIndex };
  }

  private stickyFileIndex(): number | null {
    if (!this.onScreen) return null;
    return resolveStickyFileIndex(this.onScreen.geometry, this.offset);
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
