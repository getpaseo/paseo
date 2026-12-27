import { useCallback, useMemo, useRef, useState } from "react";

/**
 * A web SortableList draws its first rows and holds the place of later ones with an estimated
 * height until they come within a screen of the visible area, so opening a long list (the sidebar
 * at hundreds of workspaces) costs about a screenful of rows. Every row stays a sortable, so
 * dragging and keyboard reordering still see the whole list. A drawn row stays drawn.
 */
export interface RowWindow {
  /** Calls `onNear` once `node` is within a screen of its scroll container's visible area. */
  watch: (node: unknown, onNear: () => void) => () => void;
  reportHeight: (key: string, height: number) => void;
}

/** How many rows each list draws in its first render. */
export const FIRST_RENDER_ROWS = 24;
const DEFAULT_ROW_HEIGHT = 40;

function scrollContainerOf(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll") return parent;
  }
  return null;
}

/** One IntersectionObserver per scroll container, shared by every list inside it. */
const observersByRoot = new Map<
  HTMLElement | null,
  { observer: IntersectionObserver; callbacks: Map<Element, () => void> }
>();

/** Drops a scroll container's observer once no row in it is waiting. */
function releaseIfIdle(root: HTMLElement | null): void {
  const entry = observersByRoot.get(root);
  if (!entry || entry.callbacks.size > 0) return;
  entry.observer.disconnect();
  observersByRoot.delete(root);
}

/** Scroll containers that still hold an observer. Tests read this to catch leaks. */
export function watchedScrollContainerCount(): number {
  return observersByRoot.size;
}

function watchNearViewport(target: unknown, onNear: () => void): () => void {
  if (!(target instanceof HTMLElement) || typeof IntersectionObserver === "undefined") {
    onNear();
    return () => {};
  }
  const node = target;
  const root = scrollContainerOf(node);
  let entry = observersByRoot.get(root);
  if (!entry) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (!record.isIntersecting) continue;
          const callback = callbacks.get(record.target);
          callbacks.delete(record.target);
          observer.unobserve(record.target);
          callback?.();
        }
        releaseIfIdle(root);
      },
      { root, rootMargin: "100% 0px" },
    );
    entry = { observer, callbacks };
    observersByRoot.set(root, entry);
  }
  const { observer, callbacks } = entry;
  callbacks.set(node, onNear);
  observer.observe(node);
  return () => {
    if (!callbacks.delete(node)) return;
    observer.unobserve(node);
    releaseIfIdle(root);
  };
}

/** The list's row window, and the height a row not drawn yet holds: the average of drawn rows. */
export function useRowWindow(enabled: boolean): {
  rowWindow: RowWindow | null;
  estimate: number;
} {
  const heightsRef = useRef(new Map<string, number>());
  const [estimate, setEstimate] = useState(DEFAULT_ROW_HEIGHT);
  const reportHeight = useCallback((key: string, height: number) => {
    const heights = heightsRef.current;
    if (height <= 0 || heights.get(key) === height) return;
    heights.set(key, height);
    let total = 0;
    for (const value of heights.values()) total += value;
    const average = Math.round(total / heights.size);
    setEstimate((current) => (Math.abs(current - average) >= 1 ? average : current));
  }, []);
  const rowWindow = useMemo<RowWindow | null>(
    () => (enabled ? { watch: watchNearViewport, reportHeight } : null),
    [enabled, reportHeight],
  );
  return { rowWindow, estimate };
}

export function measureRowHeight(node: unknown): number {
  return node instanceof HTMLElement ? node.offsetHeight : 0;
}
