import type { DiffDocumentModel, DiffFileSection, DiffRow } from "../types";

const ROWS_PER_CHUNK = 32;

/** Rows taller than this, once wrapped or holding a review thread, span several chunks. */
export const MAXIMUM_CHUNK_HEIGHT = 1024;

/** A piece of a file's body that is recorded as one unit. */
export interface DiffChunk {
  key: string;
  top: number;
  height: number;
  /** The rows it shows any part of. */
  rows: DiffRow[];
  /** Whether it ends with the border that closes the file. */
  closesFile: boolean;
}

/**
 * Cuts by row count rather than by height, so a review thread opening in one chunk moves the
 * chunks below it without changing which lines they hold.
 */
export function chunksInWindow(
  model: DiffDocumentModel,
  file: DiffFileSection,
  window: { top: number; bottom: number },
): DiffChunk[] {
  if (file.isCollapsed) return [];
  const chunks: DiffChunk[] = [];
  const blockCount = Math.max(1, Math.ceil((file.rowEnd - file.rowStart) / ROWS_PER_CHUNK));
  for (let block = 0; block < blockCount; block += 1) {
    const rowStart = file.rowStart + block * ROWS_PER_CHUNK;
    const rowEnd = Math.min(file.rowEnd, rowStart + ROWS_PER_CHUNK);
    const blockTop = block === 0 ? file.bodyTop : model.rows[rowStart]!.top;
    const blockBottom = block === blockCount - 1 ? file.bottom : model.rows[rowEnd]!.top;
    if (blockBottom <= window.top) continue;
    if (blockTop >= window.bottom) break;
    for (let slice = 0, top = blockTop; top < blockBottom; slice += 1) {
      const bottom = Math.min(blockBottom, top + MAXIMUM_CHUNK_HEIGHT);
      if (bottom > window.top && top < window.bottom) {
        const [sliceTop, sliceBottom] = [top, bottom];
        chunks.push({
          key: `${file.path}:${block}:${slice}`,
          top,
          height: bottom - top,
          rows: model.rows
            .slice(rowStart, rowEnd)
            .filter((row) => row.top < sliceBottom && row.top + row.height > sliceTop),
          closesFile: bottom === file.bottom,
        });
      }
      top = bottom;
    }
  }
  return chunks;
}
