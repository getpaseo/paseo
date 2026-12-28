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
  settle: () => void;
}

/**
 * Decides which cells of one scroll container mount their contents.
 *
 * An IntersectionObserver is the authority: it sees every way a cell can enter or leave the
 * window, including a reorder or a resize elsewhere in the list, and it reports everything as
 * outside once the container is hidden. It answers a frame late, so the moments that would show
 * empty space for that frame are also measured directly: a cell appearing, and the container
 * coming back on screen or growing.
 */
export function createViewportWindowModel(): ViewportWindowModel {
  const cells = new Map<Element, AttachedCell>();
  let viewport: HTMLElement | null = null;
  let intersections: IntersectionObserver | null = null;
  let sizes: ResizeObserver | null = null;

  function mountNearCells(nodes: Iterable<Element>): void {
    if (!viewport) return;
    const bounds = viewport.getBoundingClientRect();
    if (bounds.height === 0) return;
    const overscan = bounds.height * OVERSCAN_VIEWPORTS;
    const near: AttachedCell[] = [];
    for (const node of nodes) {
      const cell = cells.get(node);
      const rect = node.getBoundingClientRect();
      if (cell && rect.bottom >= bounds.top - overscan && rect.top <= bounds.bottom + overscan) {
        near.push(cell);
      }
    }
    for (const cell of near) cell.setNear(true);
  }

  function handleIntersections(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) cells.get(entry.target)?.setNear(entry.isIntersecting);
  }

  function handleSizes(entries: ResizeObserverEntry[]): void {
    let viewportResized = false;
    for (const entry of entries) {
      if (entry.target === viewport) viewportResized = true;
      else cells.get(entry.target)?.recordHeight(entry.contentRect.height);
    }
    // Resize callbacks run before paint, so committing here shows no empty frame.
    if (viewportResized) flushSync(() => mountNearCells(cells.keys()));
  }

  function attachViewport(node: HTMLElement): () => void {
    viewport = node;
    intersections = new IntersectionObserver(handleIntersections, {
      root: node,
      rootMargin: `${OVERSCAN_VIEWPORTS * 100}% 0px`,
    });
    sizes = new ResizeObserver(handleSizes);
    sizes.observe(node);
    for (const cell of cells.keys()) {
      intersections.observe(cell);
      sizes.observe(cell);
    }
    mountNearCells(cells.keys());

    // Focus has reached its next element by the following frame.
    let settling = 0;
    const settleAfterFocusMoves = () => {
      cancelAnimationFrame(settling);
      settling = requestAnimationFrame(() => {
        for (const cell of cells.values()) cell.settle();
      });
    };
    node.addEventListener("focusout", settleAfterFocusMoves);

    return () => {
      cancelAnimationFrame(settling);
      node.removeEventListener("focusout", settleAfterFocusMoves);
      intersections?.disconnect();
      sizes?.disconnect();
      intersections = null;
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
      settle,
    };

    return {
      attach(next) {
        node = next;
        cells.set(next, attached);
        intersections?.observe(next);
        sizes?.observe(next);
        mountNearCells([next]);
        return () => {
          intersections?.unobserve(next);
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
