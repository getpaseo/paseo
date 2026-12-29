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

export interface NativeWindowCell {
  attach: (node: MeasurableNode) => () => void;
  setEstimate: (estimate: number) => void;
  onLayout: (height: number) => void;
  setFocused: (focused: boolean) => void;
  /** Keeps this cell and the cells around it mounted until the returned release runs. */
  hold: () => () => void;
}

export interface NativeViewportWindowModel {
  attachViewport: (node: NativeScrollContainerNode) => () => void;
  setActive: (active: boolean) => void;
  onScroll: (offsetY: number, layoutHeight?: number) => void;
  onViewportLayout: (height: number) => void;
  onContentSizeChange: (contentHeight: number) => void;
  createCell: (options: {
    parent: NativeWindowCell | null;
    publish: (snapshot: CellSnapshot) => void;
  }) => NativeWindowCell;
}

interface AttachedCell {
  setNear: (near: boolean) => void;
  recordHeight: (height: number) => void;
}

interface Reach {
  top: number;
  bottom: number;
}

const DEFAULT_SCHEDULER: FrameScheduler = {
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (id) => cancelAnimationFrame(id),
};

function isWithin(top: number, bottom: number, reach: Reach | null): boolean {
  return reach !== null && bottom >= reach.top && top <= reach.bottom;
}

/**
 * Decides which cells of one Fabric scroll container mount their contents.
 *
 * Positions are measured in content space (`cellRect.top - innerViewRect.top`) so live native
 * scroll offsets that run ahead of Fabric's `ScrollViewState` cancel out cleanly, while `scrollY`
 * comes from `onScroll`.
 */
export function createNativeViewportWindowModel(
  scheduler: FrameScheduler = DEFAULT_SCHEDULER,
): NativeViewportWindowModel {
  const cells = new Map<MeasurableNode, AttachedCell>();
  let scrollNode: NativeScrollContainerNode | null = null;
  let active = true;
  let viewportHeight = 0;
  let scrollY = 0;
  let scheduledFrame: number | null = null;

  function cancelScheduled(): void {
    if (scheduledFrame === null) return;
    scheduler.cancelFrame(scheduledFrame);
    scheduledFrame = null;
  }

  function readViewportNode(): MeasurableNode | null {
    if (!scrollNode) return null;
    return scrollNode.getNativeScrollRef?.() ?? scrollNode;
  }

  function readViewportHeight(): number {
    if (!active) return 0;
    const viewportNode = readViewportNode();
    if (viewportNode?.getBoundingClientRect) {
      const rect = viewportNode.getBoundingClientRect();
      if (rect.height > 0) {
        viewportHeight = rect.height;
        return rect.height;
      }
      return 0;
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

  /** The content-space vertical range cells mount in, or null while hidden. */
  function measureReach(): Reach | null {
    const height = readViewportHeight();
    if (height <= 0) return null;
    const overscan = height * OVERSCAN_VIEWPORTS;
    return { top: scrollY - overscan, bottom: scrollY + height + overscan };
  }

  function updateCells(): void {
    const reach = measureReach();
    if (reach === null) {
      for (const cell of cells.values()) {
        cell.setNear(false);
      }
      return;
    }
    const contentTop = readContentOriginTop();
    if (contentTop === null) return;
    // Measure every cell before publishing any mount/unmount state change.
    const measured: Array<{ cell: AttachedCell; height: number; near: boolean }> = [];
    for (const [node, cell] of cells) {
      if (!node.getBoundingClientRect) continue;
      const rect = node.getBoundingClientRect();
      const top = rect.top - contentTop;
      const bottom = top + rect.height;
      measured.push({ cell, height: rect.height, near: isWithin(top, bottom, reach) });
    }
    for (const { cell, height, near } of measured) {
      cell.recordHeight(height);
      cell.setNear(near);
    }
  }

  function scheduleUpdate(): void {
    if (scheduledFrame !== null) return;
    scheduledFrame = scheduler.requestFrame(() => {
      scheduledFrame = null;
      updateCells();
    });
  }

  function attachViewport(node: NativeScrollContainerNode): () => void {
    scrollNode = node;
    updateCells();
    return () => {
      cancelScheduled();
      if (scrollNode === node) {
        scrollNode = null;
      }
    };
  }

  function setActive(nextActive: boolean): void {
    if (active === nextActive) return;
    active = nextActive;
    cancelScheduled();
    updateCells();
  }

  function onScroll(offsetY: number, layoutHeight?: number): void {
    scrollY = Math.max(0, offsetY);
    if (layoutHeight !== undefined && layoutHeight > 0) {
      viewportHeight = layoutHeight;
    }
    scheduleUpdate();
  }

  function onViewportLayout(height: number): void {
    const previous = viewportHeight;
    viewportHeight = Math.max(0, height);
    if (previous === 0 && viewportHeight > 0) {
      cancelScheduled();
      updateCells();
      return;
    }
    scheduleUpdate();
  }

  function onContentSizeChange(contentHeight: number): void {
    const currentViewportHeight = readViewportHeight();
    if (currentViewportHeight > 0) {
      const maxScrollY = Math.max(0, contentHeight - currentViewportHeight);
      if (scrollY > maxScrollY) {
        scrollY = maxScrollY;
      }
    }
    scheduleUpdate();
  }

  function createCell({
    parent,
    publish,
  }: Parameters<NativeViewportWindowModel["createCell"]>[0]): NativeWindowCell {
    let node: MeasurableNode | null = null;
    let near = false;
    let holds = 0;
    let focused = false;
    let releaseParentFocusHold: (() => void) | null = null;
    let estimate = 0;
    let snapshot = INITIAL_CELL;

    function settle(): void {
      if (!node) return;
      const mounted = near || holds > 0 || focused;
      if (mounted === snapshot.mounted) return;
      snapshot = { ...snapshot, mounted };
      publish(snapshot);
    }

    const attached: AttachedCell = {
      setNear(next) {
        near = next;
        settle();
      },
      recordHeight(height) {
        if (!snapshot.mounted || height === 0) return;
        snapshot = { ...snapshot, measured: { height, estimate } };
      },
    };

    return {
      attach(next) {
        node = next;
        cells.set(next, attached);
        if (scrollNode && next.getBoundingClientRect) {
          const reach = measureReach();
          const contentTop = readContentOriginTop();
          if (reach !== null && contentTop !== null) {
            const rect = next.getBoundingClientRect();
            const top = rect.top - contentTop;
            if (isWithin(top, top + rect.height, reach)) {
              attached.setNear(true);
            }
          }
        }
        return () => {
          releaseParentFocusHold?.();
          releaseParentFocusHold = null;
          focused = false;
          cells.delete(next);
          node = null;
        };
      },
      setEstimate(next) {
        estimate = next;
      },
      onLayout(height) {
        if (snapshot.mounted && height > 0) {
          snapshot = { ...snapshot, measured: { height, estimate } };
        }
        scheduleUpdate();
      },
      setFocused(nextFocused) {
        if (focused === nextFocused) return;
        focused = nextFocused;
        if (nextFocused) {
          releaseParentFocusHold ??= parent?.hold() ?? null;
          settle();
        } else {
          releaseParentFocusHold?.();
          releaseParentFocusHold = null;
          scheduleUpdate();
        }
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

  return {
    attachViewport,
    setActive,
    onScroll,
    onViewportLayout,
    onContentSizeChange,
    createCell,
  };
}
