/** Viewports of contents kept mounted above the visible area, and again below it. */
export const OVERSCAN_VIEWPORTS = 1;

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

export interface Reach {
  top: number;
  bottom: number;
}

export interface CellBounds {
  top: number;
  bottom: number;
  height: number;
}

export interface WindowCell<Node = unknown> {
  attach: (node: Node) => () => void;
  setEstimate: (estimate: number) => void;
  recordLayoutHeight: (height: number) => void;
  setFocused: (focused: boolean) => void;
  /** Keeps this cell and the cells around it mounted until the returned release runs. */
  hold: () => () => void;
}

export interface ViewportWindowCellEvents<Node = unknown> {
  onFocus: (cell: WindowCell<Node>) => void;
  onBlur: (cell: WindowCell<Node>) => void;
}

export interface ViewportWindowCellRegistry<Node = unknown> {
  createCell: (options: {
    parent: WindowCell<Node> | null;
    publish: (snapshot: CellSnapshot) => void;
  }) => WindowCell<Node>;
}

export interface ViewportWindowCoreHost<Node, MeasureContext = void> {
  /** The vertical range in the host's coordinate space where cells mount, or null when hidden. */
  measureReach: () => Reach | null;
  /** Optional per-pass setup (e.g. reading content origin once). Return null to skip the pass. */
  beginMeasurePass?: () => MeasureContext | null;
  /** Measures one attached cell node in the same coordinate space as `measureReach`. */
  measureCell: (node: Node, context: MeasureContext) => CellBounds | null;
  /** Synchronous DOM focus check for platforms where `node.contains(document.activeElement)` works. */
  isNodeFocused?: (node: Node) => boolean;
  onCellAttach?: (node: Node) => void;
  onCellDetach?: (node: Node) => void;
  onCellLayout?: () => void;
}

export interface ViewportWindowCore<Node = unknown> extends ViewportWindowCellRegistry<Node> {
  updateCells: () => void;
  getAttachedNodes: () => IterableIterator<Node>;
}

interface AttachedCell {
  setNear: (near: boolean) => void;
  recordHeight: (height: number) => void;
}

export function computeReach(viewportStart: number, viewportHeight: number): Reach | null {
  if (viewportHeight <= 0) return null;
  const overscan = viewportHeight * OVERSCAN_VIEWPORTS;
  return { top: viewportStart - overscan, bottom: viewportStart + viewportHeight + overscan };
}

export function isWithinReach(top: number, bottom: number, reach: Reach | null): boolean {
  return reach !== null && bottom >= reach.top && top <= reach.bottom;
}

export function resolvePlaceholderHeight(
  measured: MeasuredHeight | null,
  estimatedHeight: number,
): number {
  const height = measured ? measured.height + estimatedHeight - measured.estimate : estimatedHeight;
  return Math.max(0, height);
}

/**
 * Shared cell-lifecycle core for all `ViewportWindow` hosts (web DOM and GPUI Fabric).
 *
 * Owns overscan reach checks, batch read-before-write measurement passes, last nonzero measured
 * height retention, counted holds with ancestor propagation, and focus settlement. Platform hosts
 * supply only how they read viewport reach, measure cell bounds, and schedule updates.
 */
export function createViewportWindowCore<Node, MeasureContext = void>(
  host: ViewportWindowCoreHost<Node, MeasureContext>,
): ViewportWindowCore<Node> {
  const cells = new Map<Node, AttachedCell>();

  function updateCells(): void {
    const reach = host.measureReach();
    if (reach === null) {
      for (const cell of cells.values()) {
        cell.setNear(false);
      }
      return;
    }

    const context = host.beginMeasurePass ? host.beginMeasurePass() : (undefined as MeasureContext);
    if (context === null) return;

    // Every read comes before the first write, so layout runs once per measurement pass.
    const measured: Array<{ cell: AttachedCell; height: number; near: boolean }> = [];
    for (const [node, cell] of cells) {
      const bounds = host.measureCell(node, context);
      if (!bounds) continue;
      measured.push({
        cell,
        height: bounds.height,
        near: isWithinReach(bounds.top, bounds.bottom, reach),
      });
    }
    for (const { cell, height, near } of measured) {
      cell.recordHeight(height);
      cell.setNear(near);
    }
  }

  function createCell({
    parent,
    publish,
  }: Parameters<ViewportWindowCellRegistry<Node>["createCell"]>[0]): WindowCell<Node> {
    let node: Node | null = null;
    let near = false;
    let holds = 0;
    let focused = false;
    let releaseParentFocusHold: (() => void) | null = null;
    let estimate = 0;
    let lastLayoutHeight: number | null = null;
    let snapshot = INITIAL_CELL;

    function settle(): void {
      if (!node) return;
      const mounted = near || holds > 0 || focused || (host.isNodeFocused?.(node) ?? false);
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
        if (!snapshot.mounted || height <= 0) return;
        snapshot = { ...snapshot, measured: { height, estimate } };
      },
    };

    return {
      attach(next) {
        node = next;
        cells.set(next, attached);
        host.onCellAttach?.(next);
        const reach = host.measureReach();
        if (reach !== null) {
          const context = host.beginMeasurePass
            ? host.beginMeasurePass()
            : (undefined as MeasureContext);
          if (context !== null) {
            const bounds = host.measureCell(next, context);
            if (bounds && isWithinReach(bounds.top, bounds.bottom, reach)) {
              attached.setNear(true);
            }
          }
        }
        return () => {
          host.onCellDetach?.(next);
          cells.delete(next);
          focused = false;
          releaseParentFocusHold?.();
          releaseParentFocusHold = null;
          lastLayoutHeight = null;
          node = null;
        };
      },
      setEstimate(next) {
        estimate = next;
      },
      recordLayoutHeight(height) {
        const matchesLastLayout = height === lastLayoutHeight;
        const matchesInitialMeasured =
          lastLayoutHeight === null && height === snapshot.measured?.height;
        lastLayoutHeight = height;
        attached.recordHeight(height);
        if (matchesLastLayout || matchesInitialMeasured) {
          return;
        }
        host.onCellLayout?.();
      },
      setFocused(nextFocused) {
        if (focused === nextFocused) return;
        focused = nextFocused;
        if (nextFocused) {
          releaseParentFocusHold = parent?.hold() ?? null;
        } else {
          releaseParentFocusHold?.();
          releaseParentFocusHold = null;
        }
        settle();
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
    createCell,
    updateCells,
    getAttachedNodes: () => cells.keys(),
  };
}
