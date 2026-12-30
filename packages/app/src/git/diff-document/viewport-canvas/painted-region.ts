import { resolveVisibleFileSections } from "../header-layout";
import type { DiffDocumentModel, DiffFileSection } from "../types";
import { MAXIMUM_CHUNK_HEIGHT } from "./chunks";
import type { PaintWindow } from "./paint-window";

type Span = Pick<PaintWindow, "top" | "bottom">;

/** The part of a diff the canvas shows. Touch targets for what is painted cover the same files. */
export interface PaintedRegion {
  model: DiffDocumentModel;
  window: Span;
  files: DiffFileSection[];
}

export function paintedRegion(model: DiffDocumentModel, window: Span): PaintedRegion {
  const { files } = resolveVisibleFileSections({
    files: model.files,
    scrollTop: window.top,
    viewportHeight: window.bottom - window.top,
    overscan: 0,
  });
  return { model, window, files };
}

/**
 * The lines that need measured text before a window is painted. Pictures show whole chunks, so
 * these reach past the window.
 */
export function materializationWindowFor(window: Span): { top: number; height: number } {
  return {
    top: window.top - MAXIMUM_CHUNK_HEIGHT,
    height: window.bottom - window.top + 2 * MAXIMUM_CHUNK_HEIGHT,
  };
}
