import {
  computeReach,
  createViewportWindowCore,
  type ViewportWindowCellEvents,
  type ViewportWindowCellRegistry,
  type WindowCell,
} from "./viewport-window-core";

export interface ViewportRect {
  top: number;
  height: number;
}

export interface MeasurableNode {
  getBoundingClientRect?: () => ViewportRect;
}

export interface NativeScrollContainerNode extends MeasurableNode {
  getInnerViewRef?: () => MeasurableNode | null;
  getNativeScrollRef?: () => MeasurableNode | null;
}

export interface FrameScheduler {
  requestFrame: (callback: () => void) => number;
  cancelFrame: (id: number) => void;
}

export interface GpuiViewportWindowModel extends ViewportWindowCellRegistry<MeasurableNode> {
  attachViewport: (node: NativeScrollContainerNode) => () => void;
  setActive: (active: boolean) => void;
  onScroll: (offsetY: number, layoutHeight?: number) => void;
  onViewportLayout: (height: number) => void;
  onContentSizeChange: (contentHeight: number) => void;
  notifyContentRegionLayout: (regionKey: unknown, y: number, height: number) => void;
  notifyContentLayout: () => void;
  cellEvents: ViewportWindowCellEvents<MeasurableNode>;
}

const DEFAULT_SCHEDULER: FrameScheduler = {
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (id) => cancelAnimationFrame(id),
};

/**
 * GPUI Fabric host adapter for `ViewportWindow`.
 *
 * Positions are measured in content space (`cellRect.top - innerViewRect.top`) so live native
 * scroll offsets that run ahead of Fabric's `ScrollViewState` cancel out cleanly, while `scrollY`
 * comes from `onScroll`.
 */
export function createGpuiViewportWindowModel(
  scheduler: FrameScheduler = DEFAULT_SCHEDULER,
): GpuiViewportWindowModel {
  let scrollNode: NativeScrollContainerNode | null = null;
  let active = true;
  let viewportHeight = 0;
  let lastContentHeight: number | null = null;
  let scrollY = 0;
  let scheduledFrame: number | null = null;
  const pendingBlurs = new Set<WindowCell<MeasurableNode>>();
  const objectRegionLayouts = new WeakMap<object, { y: number; height: number }>();
  const primitiveRegionLayouts = new Map<string | number, { y: number; height: number }>();

  function cancelScheduled(): void {
    if (scheduledFrame === null) return;
    scheduler.cancelFrame(scheduledFrame);
    scheduledFrame = null;
  }

  function readViewportNode(): MeasurableNode | null {
    if (!scrollNode) return null;
    return scrollNode.getNativeScrollRef?.() ?? scrollNode;
  }

  /**
   * Returns 0 only while inactive or before any layout height is known; falls back to the cached
   * `viewportHeight` if a transient unlaid-out `getBoundingClientRect()` reports 0 while active.
   */
  function readViewportHeight(): number {
    if (!active) return 0;
    const viewportNode = readViewportNode();
    if (viewportNode?.getBoundingClientRect) {
      const rect = viewportNode.getBoundingClientRect();
      if (rect.height > 0) {
        viewportHeight = rect.height;
        return rect.height;
      }
    }
    return viewportHeight;
  }

  function readContentOriginTop(): number | null {
    const inner = scrollNode?.getInnerViewRef?.() ?? null;
    if (inner?.getBoundingClientRect) {
      return inner.getBoundingClientRect().top;
    }
    const viewportNode = readViewportNode();
    if (viewportNode?.getBoundingClientRect) {
      return viewportNode.getBoundingClientRect().top - scrollY;
    }
    return null;
  }

  function drainPendingBlurs(): void {
    if (pendingBlurs.size === 0) return;
    const cells = Array.from(pendingBlurs);
    pendingBlurs.clear();
    for (const cell of cells) {
      cell.setFocused(false);
    }
  }

  function runUpdate(): void {
    drainPendingBlurs();
    core.updateCells();
  }

  function scheduleUpdate(): void {
    if (scheduledFrame !== null) return;
    scheduledFrame = scheduler.requestFrame(() => {
      scheduledFrame = null;
      runUpdate();
    });
  }

  const core = createViewportWindowCore<MeasurableNode, number>({
    measureReach() {
      return computeReach(scrollY, readViewportHeight());
    },
    beginMeasurePass: readContentOriginTop,
    measureCell(node, contentTop) {
      if (!node.getBoundingClientRect) return null;
      const rect = node.getBoundingClientRect();
      const top = rect.top - contentTop;
      return { top, bottom: top + rect.height, height: rect.height };
    },
    onCellLayout: scheduleUpdate,
  });

  function attachViewport(node: NativeScrollContainerNode): () => void {
    scrollNode = node;
    runUpdate();
    return () => {
      cancelScheduled();
      pendingBlurs.clear();
      primitiveRegionLayouts.clear();
      if (scrollNode === node) {
        scrollNode = null;
      }
    };
  }

  function clampScrollY(contentHeight: number): void {
    if (!active || contentHeight <= 0) return;
    let currentViewportHeight = viewportHeight > 0 ? viewportHeight : readViewportHeight();
    if (currentViewportHeight <= 0) return;
    if (scrollY > Math.max(0, contentHeight - currentViewportHeight)) {
      // Re-read the live viewport height before lowering scrollY in case onContentSizeChange
      // arrived ahead of onViewportLayout during a simultaneous shrink.
      const liveViewportHeight = readViewportHeight();
      if (liveViewportHeight > 0) {
        currentViewportHeight = liveViewportHeight;
      }
      const maxScrollY = Math.max(0, contentHeight - currentViewportHeight);
      if (scrollY > maxScrollY) {
        scrollY = maxScrollY;
      }
    }
  }

  function readLiveContentHeight(fallback: number): number {
    const inner = scrollNode?.getInnerViewRef?.() ?? null;
    if (inner?.getBoundingClientRect) {
      const height = inner.getBoundingClientRect().height;
      if (height > 0) return height;
    }
    return fallback;
  }

  function setActive(nextActive: boolean): void {
    if (active === nextActive) return;
    active = nextActive;
    cancelScheduled();
    if (active && lastContentHeight !== null) {
      clampScrollY(readLiveContentHeight(lastContentHeight));
    }
    runUpdate();
  }

  function onScroll(offsetY: number, layoutHeight?: number): void {
    // Ignore zero-height scroll events emitted while a hidden scroll container collapses.
    if (layoutHeight !== undefined && layoutHeight <= 0) {
      scheduleUpdate();
      return;
    }
    scrollY = Math.max(0, offsetY);
    if (layoutHeight !== undefined && layoutHeight > 0) {
      viewportHeight = layoutHeight;
    }
    scheduleUpdate();
  }

  function onViewportLayout(height: number): void {
    const nextHeight = Math.max(0, height);
    if (nextHeight === viewportHeight) return;
    const previous = viewportHeight;
    viewportHeight = nextHeight;
    if (previous === 0 && viewportHeight > 0) {
      cancelScheduled();
      runUpdate();
      return;
    }
    scheduleUpdate();
  }

  function onContentSizeChange(contentHeight: number): void {
    const nextContentHeight = Math.max(0, contentHeight);
    if (nextContentHeight === lastContentHeight) return;
    lastContentHeight = nextContentHeight;
    // A hidden container reports contentHeight 0; never clamp scrollY to 0 while hidden.
    clampScrollY(nextContentHeight);
    scheduleUpdate();
  }

  function notifyContentRegionLayout(regionKey: unknown, y: number, height: number): void {
    const nextHeight = Math.max(0, height);
    if (typeof regionKey === "object" && regionKey !== null) {
      const previous = objectRegionLayouts.get(regionKey);
      if (previous && previous.y === y && previous.height === nextHeight) {
        return;
      }
      objectRegionLayouts.set(regionKey, { y, height: nextHeight });
      scheduleUpdate();
      return;
    }
    if (typeof regionKey === "number" || typeof regionKey === "string") {
      const previous = primitiveRegionLayouts.get(regionKey);
      if (previous && previous.y === y && previous.height === nextHeight) {
        return;
      }
      primitiveRegionLayouts.set(regionKey, { y, height: nextHeight });
      scheduleUpdate();
      return;
    }
    scheduleUpdate();
  }

  const cellEvents: ViewportWindowCellEvents<MeasurableNode> = {
    onFocus(cell) {
      pendingBlurs.delete(cell);
      cell.setFocused(true);
    },
    onBlur(cell) {
      // Defer blur settlement to the next frame so focus transfers between descendants of the same
      // cell never unmount it mid-transition.
      pendingBlurs.add(cell);
      scheduleUpdate();
    },
  };

  return {
    attachViewport,
    setActive,
    onScroll,
    onViewportLayout,
    onContentSizeChange,
    notifyContentRegionLayout,
    notifyContentLayout: scheduleUpdate,
    createCell: core.createCell,
    cellEvents,
  };
}
