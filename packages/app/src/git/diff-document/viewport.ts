export interface DiffViewport {
  width: number;
  height: number;
}

export function retainDiffViewport(current: DiffViewport, next: DiffViewport): DiffViewport {
  if (next.width <= 0 || next.height <= 0) return current;
  if (current.width === next.width && current.height === next.height) return current;
  return next;
}

/** Maximum vertical scroll offset including bottom clearance inset below the last line. */
export function maxDiffScrollTop(
  modelHeight: number,
  viewportHeight: number,
  contentInsetBottom = 0,
): number {
  return Math.max(0, Math.max(modelHeight, viewportHeight) + contentInsetBottom - viewportHeight);
}
