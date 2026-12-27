/**
 * Native lists draw every row (or window them with `virtualized`); only web defers far rows.
 * See row-window.web.ts.
 */
export interface RowWindow {
  /** Calls `onNear` once `node` is within a screen of its scroll container's visible area. */
  watch: (node: unknown, onNear: () => void) => () => void;
  reportHeight: (key: string, height: number) => void;
}

export const FIRST_RENDER_ROWS = Number.POSITIVE_INFINITY;

export function useRowWindow(_enabled: boolean): {
  rowWindow: RowWindow | null;
  estimate: number;
} {
  return { rowWindow: null, estimate: 0 };
}

export function measureRowHeight(_node: unknown): number {
  return 0;
}

export function watchedScrollContainerCount(): number {
  return 0;
}
