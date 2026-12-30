/** The span of the diff kept ready to paint around the viewport, in document coordinates. */
export interface PaintWindow {
  top: number;
  bottom: number;
  /** False while the window is still growing to its full size. */
  full: boolean;
}

export interface PaintWindowView {
  top: number;
  viewportHeight: number;
  documentHeight: number;
}

/** Viewports kept ready on each side of the visible one. */
const OPENING_REACH = 0.5;
const MINIMUM_REACH = 3;
const FULL_REACH = 6;
/** Viewports added on each side per step, so growing never holds the thread for long. */
const GROWTH = 2;

export const EMPTY_PAINT_WINDOW: PaintWindow = { top: 0, bottom: 0, full: false };

// Worklets copy the functions they call when defined, so each is below the ones it uses.

/** Slides a span that would cross an end of the document back inside, keeping its size. */
function spanAround(view: PaintWindowView, reach: number): { top: number; bottom: number } {
  "worklet";
  const height = (2 * reach + 1) * view.viewportHeight;
  const lastTop = Math.max(0, view.documentHeight - height);
  const top = Math.min(lastTop, Math.max(0, view.top - reach * view.viewportHeight));
  return { top, bottom: Math.min(top + height, Math.max(view.documentHeight, 0)) };
}

function covers(
  outer: { top: number; bottom: number },
  inner: { top: number; bottom: number },
): boolean {
  "worklet";
  return outer.top <= inner.top && outer.bottom >= inner.bottom;
}

/** A small window around the viewport, for a diff to appear at once. */
export function openPaintWindow(view: PaintWindowView): PaintWindow {
  "worklet";
  const opened = spanAround(view, OPENING_REACH);
  return { ...opened, full: covers(opened, spanAround(view, FULL_REACH)) };
}

export function showsViewport(window: PaintWindow, view: PaintWindowView): boolean {
  "worklet";
  return covers(window, spanAround(view, 0));
}

/**
 * The window to paint next, or the same window when it is enough. It grows in steps to its full
 * size, then rests until the viewport nears its edge.
 */
export function advancePaintWindow(window: PaintWindow, view: PaintWindowView): PaintWindow {
  "worklet";
  if (window.full && covers(window, spanAround(view, MINIMUM_REACH))) return window;
  if (!showsViewport(window, view)) return openPaintWindow(view);
  const target = spanAround(view, FULL_REACH);
  const growth = GROWTH * view.viewportHeight;
  const grown = {
    top: Math.max(target.top, window.top - growth),
    bottom: Math.min(target.bottom, window.bottom + growth),
  };
  return { ...grown, full: covers(grown, target) };
}
