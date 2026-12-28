import type { DiffFileSection } from "./types";

export interface VisibleDiffFileSections {
  files: DiffFileSection[];
  sticky: { file: DiffFileSection; y: number } | null;
}

export function diffInteractionWindowTop(scrollTop: number, viewportHeight: number): number {
  "worklet";
  const bucketHeight = Math.max(1, viewportHeight * 2);
  return Math.floor(Math.max(0, scrollTop) / bucketHeight) * bucketHeight;
}

export function diffMaterializationWindow(
  windowTop: number,
  viewportHeight: number,
): { top: number; height: number } {
  return {
    top: Math.max(0, windowTop - viewportHeight * 2),
    height: viewportHeight * 5,
  };
}

/** Vertical offset of a sticky file header: 0 while pinned, negative as the next file pushes it out. */
export function stickyHeaderOffsetY(input: {
  fileBottom: number;
  scrollOffset: number;
  headerHeight: number;
}): number {
  return Math.min(0, input.fileBottom - input.scrollOffset - input.headerHeight);
}

/** Where a file's header sits in the document: at the viewport top while the file is behind it. */
export function pinnedHeaderTop(
  file: Pick<DiffFileSection, "top" | "bottom" | "headerHeight">,
  scrollTop: number,
): number {
  "worklet";
  return Math.max(file.top, Math.min(scrollTop, file.bottom - file.headerHeight));
}

export function resolveVisibleFileSections(input: {
  files: readonly DiffFileSection[];
  scrollTop: number;
  viewportHeight: number;
  overscan: number;
}): VisibleDiffFileSections {
  if (input.files.length === 0 || input.viewportHeight <= 0) {
    return { files: [], sticky: null };
  }
  const visibleTop = Math.max(0, input.scrollTop - input.overscan);
  const visibleBottom = input.scrollTop + input.viewportHeight + input.overscan;
  const start = firstFileWhoseEndExceeds(input.files, visibleTop);
  const files: DiffFileSection[] = [];
  for (let index = start; index < input.files.length; index += 1) {
    const file = input.files[index];
    if (!file || file.top >= visibleBottom) break;
    files.push(file);
  }
  const stickyFile = input.files[firstFileWhoseEndExceeds(input.files, input.scrollTop)] ?? null;
  const sticky = stickyFile
    ? {
        file: stickyFile,
        y: stickyHeaderOffsetY({
          fileBottom: stickyFile.bottom,
          scrollOffset: input.scrollTop,
          headerHeight: stickyFile.headerHeight,
        }),
      }
    : null;
  return { files, sticky };
}

function firstFileWhoseEndExceeds(files: readonly DiffFileSection[], offset: number): number {
  let low = 0;
  let high = files.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const file = files[middle];
    if (file && file.bottom <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}
