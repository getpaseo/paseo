export interface TabStripMeasure {
  /** The selected tab's left edge and width, in the strip's content coordinates. */
  tabX: number;
  tabWidth: number;
  /** The strip's visible width and current horizontal scroll offset. */
  viewWidth: number;
  offset: number;
}

/**
 * The scroll offset that brings the selected tab fully into view, or null when it already is.
 * A clipped tab is centered when the strip is wider than it, else aligned to the strip's start.
 */
export function resolveTabRevealOffset(input: TabStripMeasure): number | null {
  const { tabX, tabWidth, viewWidth, offset } = input;
  if (viewWidth <= 0) return null;
  if (tabX >= offset && tabX + tabWidth <= offset + viewWidth) return null;
  return Math.max(0, tabX - Math.max(0, (viewWidth - tabWidth) / 2));
}
