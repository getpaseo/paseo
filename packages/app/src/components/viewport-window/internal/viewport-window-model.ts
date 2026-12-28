import { flushSync } from "react-dom";

/** Viewports of contents kept mounted above the visible area, and again below it. */
const OVERSCAN_VIEWPORTS = 1;

export interface MeasuredHeight {
  height: number;
  /** The estimate that stood when `height` was read, so later estimates can move it. */
  estimate: number;
}

export interface CellSnapshot {
  mounted: boolean;
  measured: MeasuredHeight | null;
}

export const INITIAL_CELL: CellSnapshot = { mounted: false, measured: null };

export interface WindowCell {
  attach: (node: HTMLElement) => () => void;
  setEstimate: (estimate: number) => void;
  /** Keeps this cell and the cells around it mounted until the returned release runs. */
  hold: () => () => void;
}

export interface ViewportWindowModel {
  attachViewport: (viewport: HTMLElement) => () => void;
  createCell: (options: {
    parent: WindowCell | null;
    publish: (snapshot: CellSnapshot) => void;
  }) => WindowCell;
}

interface AttachedCell {
  setNear: (near: boolean) => void;
  recordHeight: (height: number) => void;
}

interface Reach {
  top: number;
  bottom: number;
}

function isWithin(rect: DOMRect, reach: Reach | null): boolean {
  return reach !== null && rect.bottom >= reach.top && rect.top <= reach.bottom;
}

/**
 * Decides which cells of one scroll container mount their contents.
 *
 * Cells are measured against the viewport on the next animation frame after anything that can
 * move them: a scroll, a resize, or elements added, removed, or reordered in the list. The moments
 * that would show empty space until then are measured at once instead: a cell appearing, and the
 * container coming back on screen or growing.
 *
 * An IntersectionObserver would replace most of this, but while one is observing, Chromium runs a
 * main-thread frame for every step of a running indicator, and those run for whole agent turns.
 */
export function createViewportWindowModel(): ViewportWindowModel {
  const cells = new Map<Element, AttachedCell>();
  let viewport: HTMLElement | null = null;
  let sizes: ResizeObserver | null = null;
  let scheduledUpdate = 0;

  /** The vertical range contents are mounted in, or null while the container is hidden. */
  function measureReach(): Reach | null {
    const bounds = viewport?.getBoundingClientRect();
    if (!bounds || bounds.height === 0) return null;
    const overscan = bounds.height * OVERSCAN_VIEWPORTS;
    return { top: bounds.top - overscan, bottom: bounds.bottom + overscan };
  }

  function updateCells(): void {
    const reach = measureReach();
    // Every read comes before the first write, so the browser lays the list out once.
    const measured = Array.from(cells, ([node, cell]) => {
      const rect = node.getBoundingClientRect();
      return { cell, height: rect.height, near: isWithin(rect, reach) };
    });
    for (const { cell, height, near } of measured) {
      cell.recordHeight(height);
      cell.setNear(near);
    }
  }

  function scheduleUpdate(): void {
    cancelAnimationFrame(scheduledUpdate);
    scheduledUpdate = requestAnimationFrame(updateCells);
  }

  function handleSizes(entries: ResizeObserverEntry[]): void {
    const viewportEntry = entries.find((entry) => entry.target === viewport);
    // Resize callbacks run before paint, so committing here shows no empty frame.
    if (viewportEntry && viewportEntry.contentRect.height > 0) flushSync(updateCells);
    else scheduleUpdate();
  }

  function attachViewport(node: HTMLElement): () => void {
    viewport = node;
    sizes = new ResizeObserver(handleSizes);
    sizes.observe(node);
    for (const cell of cells.keys()) sizes.observe(cell);
    const changes = new MutationObserver(scheduleUpdate);
    changes.observe(node, { childList: true, subtree: true });
    node.addEventListener("scroll", scheduleUpdate, { passive: true });
    // Focus has reached its next element by the following frame.
    node.addEventListener("focusout", scheduleUpdate);
    updateCells();

    return () => {
      cancelAnimationFrame(scheduledUpdate);
      node.removeEventListener("scroll", scheduleUpdate);
      node.removeEventListener("focusout", scheduleUpdate);
      changes.disconnect();
      sizes?.disconnect();
      sizes = null;
      viewport = null;
    };
  }

  function createCell({
    parent,
    publish,
  }: Parameters<ViewportWindowModel["createCell"]>[0]): WindowCell {
    let node: HTMLElement | null = null;
    let near = false;
    let holds = 0;
    let estimate = 0;
    let snapshot = INITIAL_CELL;

    function settle(): void {
      if (!node) return;
      const mounted = near || holds > 0 || node.contains(document.activeElement);
      if (mounted === snapshot.mounted) return;
      snapshot = { ...snapshot, mounted };
      publish(snapshot);
    }

    const attached: AttachedCell = {
      setNear(next) {
        near = next;
        settle();
      },
      // A hidden container reports zero, which is not a height to come back to.
      recordHeight(height) {
        if (!snapshot.mounted || height === 0) return;
        snapshot = { ...snapshot, measured: { height, estimate } };
      },
    };

    return {
      attach(next) {
        node = next;
        cells.set(next, attached);
        sizes?.observe(next);
        if (isWithin(next.getBoundingClientRect(), measureReach())) attached.setNear(true);
        return () => {
          sizes?.unobserve(next);
          cells.delete(next);
          node = null;
        };
      },
      setEstimate(next) {
        estimate = next;
      },
      hold() {
        holds += 1;
        settle();
        const releaseParent = parent?.hold();
        return () => {
          holds -= 1;
          settle();
          releaseParent?.();
        };
      },
    };
  }

  return { attachViewport, createCell };
}
