import { flushSync } from "react-dom";
import {
  computeReach,
  createViewportWindowCore,
  type ViewportWindowCellRegistry,
} from "./viewport-window-core";

export interface ViewportWindowModel extends ViewportWindowCellRegistry<HTMLElement> {
  attachViewport: (viewport: HTMLElement) => () => void;
  notifyContentLayout: () => void;
}

/**
 * Web DOM host adapter for `ViewportWindow`.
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
  let viewport: HTMLElement | null = null;
  let sizes: ResizeObserver | null = null;
  let scheduledUpdate = 0;

  const core = createViewportWindowCore<HTMLElement>({
    measureReach() {
      const bounds = viewport?.getBoundingClientRect();
      if (!bounds) return null;
      return computeReach(bounds.top, bounds.height);
    },
    measureCell(node) {
      const rect = node.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    },
    isNodeFocused(node) {
      return node.contains(document.activeElement);
    },
    onCellAttach(node) {
      sizes?.observe(node);
    },
    onCellDetach(node) {
      sizes?.unobserve(node);
    },
  });

  function scheduleUpdate(): void {
    if (!viewport) return;
    cancelAnimationFrame(scheduledUpdate);
    scheduledUpdate = requestAnimationFrame(core.updateCells);
  }

  function handleSizes(entries: ResizeObserverEntry[]): void {
    const viewportEntry = entries.find((entry) => entry.target === viewport);
    // Resize callbacks run before paint, so committing here shows no empty frame.
    if (viewportEntry && viewportEntry.contentRect.height > 0) flushSync(core.updateCells);
    else scheduleUpdate();
  }

  function attachViewport(node: HTMLElement): () => void {
    viewport = node;
    sizes = new ResizeObserver(handleSizes);
    sizes.observe(node);
    for (const cell of core.getAttachedNodes()) sizes.observe(cell);
    const changes = new MutationObserver(scheduleUpdate);
    changes.observe(node, { childList: true, subtree: true });
    node.addEventListener("scroll", scheduleUpdate, { passive: true });
    // Focus has reached its next element by the following frame.
    node.addEventListener("focusout", scheduleUpdate);
    core.updateCells();

    return () => {
      cancelAnimationFrame(scheduledUpdate);
      scheduledUpdate = 0;
      node.removeEventListener("scroll", scheduleUpdate);
      node.removeEventListener("focusout", scheduleUpdate);
      changes.disconnect();
      sizes?.disconnect();
      sizes = null;
      viewport = null;
    };
  }

  return { attachViewport, notifyContentLayout: scheduleUpdate, createCell: core.createCell };
}
