import type { DisclosureTriggerEdge } from "./strategy";

interface RowGeometry {
  id: string;
  top: number;
  height: number;
}

const edgeOf = (row: RowGeometry, edge: DisclosureTriggerEdge) =>
  edge === "top" ? row.top : row.top + row.height;

// A row must clear the reading line before the next row takes ownership.
const READING_POSITION_OFFSET_PX = 8;
export interface ReadingRowReplacements {
  get(id: string): string | undefined;
}
const NO_REPLACEMENTS: ReadingRowReplacements = new Map();

function findHiddenAnchorReplacement(input: {
  previousGeometry: readonly RowGeometry[];
  rows: readonly RowGeometry[];
  anchorId: string;
  originalAnchorId: string;
  baseScrollTop: number;
}): { row: RowGeometry; correctedTop: number } | null {
  const { previousGeometry, rows, anchorId, originalAnchorId, baseScrollTop } = input;
  const oldIndex = previousGeometry.findIndex(
    (row) => row.id === anchorId || row.id === originalAnchorId,
  );
  const oldAnchor = oldIndex >= 0 ? previousGeometry[oldIndex] : undefined;
  if (!oldAnchor) {
    return null;
  }
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  for (let index = oldIndex + 1; index < previousGeometry.length; index += 1) {
    const candidate = rowsById.get(previousGeometry[index]!.id);
    if (!candidate) continue;
    return {
      row: candidate,
      correctedTop: Math.max(
        0,
        Math.min(baseScrollTop, oldAnchor.top) + (candidate.top - oldAnchor.top),
      ),
    };
  }
  for (let index = oldIndex - 1; index >= 0; index -= 1) {
    const oldPrev = previousGeometry[index]!;
    const candidate = rowsById.get(oldPrev.id);
    if (!candidate) continue;
    return {
      row: candidate,
      correctedTop: Math.max(
        0,
        baseScrollTop + (candidate.top + candidate.height) - (oldPrev.top + oldPrev.height),
      ),
    };
  }
  return null;
}

// Content coordinates survive user scrolling. Layout commits replace the geometry;
// scroll events reuse it, without another DOM measurement pass.
export function createReadingAnchor() {
  // The row being read keeps its top. A disclosure pins the edge of its row the trigger sits on,
  // with the offset at the toggle: a toggle that shrinks the content lets the browser clamp the
  // offset before the next reconcile reads it.
  let anchor: {
    id: string;
    edge: DisclosureTriggerEdge;
    position: number;
    pinnedScrollTop?: number;
  } | null = null;
  const anchorTop = (row: RowGeometry) => ({ id: row.id, edge: "top" as const, position: row.top });
  let geometry: readonly RowGeometry[] = [];
  const readingRow = (scrollTop: number) =>
    geometry.find((row) => row.top + row.height > scrollTop + READING_POSITION_OFFSET_PX);
  const getRowId = (replacements = NO_REPLACEMENTS) =>
    anchor ? (replacements.get(anchor.id) ?? anchor.id) : null;
  const project = (
    scrollTop: number,
    row: RowGeometry | undefined,
    replacements = NO_REPLACEMENTS,
  ) => {
    if (!anchor || !row) return scrollTop;
    const replacementId = getRowId(replacements);
    if (row.id !== replacementId) return scrollTop;
    const baseScrollTop = anchor.pinnedScrollTop ?? scrollTop;
    if (replacementId !== anchor.id) {
      // A collapsed or merged row maps to a different host row: anchor cleanly to the
      // host's top edge instead of subtracting the hidden row's offset from the host's top.
      return Math.max(0, row.top + Math.min(0, baseScrollTop - anchor.position));
    }
    return baseScrollTop + edgeOf(row, anchor.edge) - anchor.position;
  };
  return {
    getRowId,
    getReadingRowId: (scrollTop: number) =>
      readingRow(scrollTop)?.id ?? geometry.at(-1)?.id ?? null,
    project,
    reset() {
      anchor = null;
    },
    // A disclosure names the row that owns its trigger and the edge the trigger sits on. That
    // edge stays in place through the toggle, even when another row sits under the reading line.
    pin(row: RowGeometry, edge: DisclosureTriggerEdge, scrollTop: number) {
      anchor = { id: row.id, edge, position: edgeOf(row, edge), pinnedScrollTop: scrollTop };
    },
    scroll(scrollTop: number) {
      const next = readingRow(scrollTop);
      anchor = next ? anchorTop(next) : null;
    },
    reconcile(
      scrollTop: number,
      rows: readonly RowGeometry[],
      userScrolled = false,
      replacements = NO_REPLACEMENTS,
      hiddenRowIds?: ReadonlySet<string>,
    ): number {
      const previousGeometry = geometry;
      geometry = rows;
      const anchorId = getRowId(replacements);
      const previous = anchor && rows.find((row) => row.id === anchorId);
      if (anchor && !previous && !userScrolled) {
        // The first virtualized commit can precede its mounted range. Keep the
        // pinned reader until it mounts, rather than adopting an unrelated row.
        if (!anchorId || !hiddenRowIds?.has(anchorId)) return scrollTop;
        const replacement = findHiddenAnchorReplacement({
          previousGeometry,
          rows,
          anchorId,
          originalAnchorId: anchor.id,
          baseScrollTop: anchor.pinnedScrollTop ?? scrollTop,
        });
        if (replacement) {
          anchor = anchorTop(replacement.row);
          return replacement.correctedTop;
        }
        const fallback = readingRow(scrollTop);
        anchor = fallback ? anchorTop(fallback) : null;
        return scrollTop;
      }
      const correctedTop = project(scrollTop, previous ?? undefined, replacements);
      // A prepend can expose the bottom of an estimated row above the reader.
      // Do not transfer ownership to it until the user moves the reading position.
      const next = previous && !userScrolled ? previous : readingRow(correctedTop);
      anchor = next ? anchorTop(next) : null;
      return correctedTop;
    },
  };
}

const LANDING_TOLERANCE_PX = 0.5;

export interface CellFrame {
  y: number;
  height: number;
}

export type NativeReadingRow = { kind: "row"; id: string } | { kind: "live-head" } | null;

/**
 * The native list runs oldest-first: a cell's `y` grows toward newer rows, and the live head
 * sits at the end. The reading line sits just below the visual top, under any overlay that
 * floats over the list there.
 */
export interface NativeReadingRowInput {
  frames: ReadonlyMap<string, CellFrame>;
  offsetY: number;
  viewportHeight: number;
  topInset: number;
}

export function resolveNativeReadingRow(input: NativeReadingRowInput): NativeReadingRow {
  const readingLine = input.offsetY + input.topInset + READING_POSITION_OFFSET_PX;
  let lastEnd = Number.NEGATIVE_INFINITY;
  let readingId: string | null = null;
  let readingStart = Number.NEGATIVE_INFINITY;
  // Cells outside the render window have no frame. A line over that gap reads the nearest
  // rendered newer cell, the same row a reader leaving it upward last saw.
  let newerId: string | null = null;
  let newerStart = Number.POSITIVE_INFINITY;
  for (const [id, frame] of input.frames) {
    const end = frame.y + frame.height;
    lastEnd = Math.max(lastEnd, end);
    // A prompt jump lands a row's top exactly on the reading line; sub-point rounding must
    // not hand it to the row before. Of two rows meeting the line, the newer one reads.
    if (frame.y - LANDING_TOLERANCE_PX <= readingLine && readingLine < end) {
      if (frame.y > readingStart) {
        readingStart = frame.y;
        readingId = id;
      }
      continue;
    }
    if (frame.y > readingLine && frame.y < newerStart) {
      newerStart = frame.y;
      newerId = id;
    }
  }
  if (readingId !== null) {
    return { kind: "row", id: readingId };
  }
  if (newerId !== null) {
    return { kind: "row", id: newerId };
  }
  return input.frames.size > 0 && readingLine >= lastEnd ? { kind: "live-head" } : null;
}
