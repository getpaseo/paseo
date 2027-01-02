/**
 * Where the grab strip of a resize handle sits and how large it is.
 *
 * An edge handle sits fully inside its panel, because hit-testing does not reliably reach a strip
 * that hangs past the border. On web, the docked left sidebar clips its content with
 * `overflow: hidden`, and the workspace that follows it in the DOM paints over anything that
 * escapes. On native, iOS `hitTest:` returns nil for points outside a view's bounds and Gesture
 * Handler's Android traversal only recurses into children whose ancestors contain the point.
 *
 * A divider handle is centred on the 1px line between two panes, which belong to neither side.
 *
 * A mouse can grab a thin strip. A finger needs a target sized for a thumb.
 */

export const POINTER_HANDLE_WIDTH = 10;
/**
 * A web scrollbar is as wide as the whole pointer strip. On an edge one runs along, the strip is
 * halved so the scrollbar can still be dragged.
 */
export const SCROLLBAR_EDGE_HANDLE_WIDTH = 5;
export const DIVIDER_HANDLE_WIDTH = 10;
export const TOUCH_HANDLE_WIDTH = 24;
export const TOUCH_HANDLE_HEIGHT = 88;

/**
 * A finger resting on the grip drifts before it commits. Requiring movement across the handle
 * before the pan activates, and failing it once the drift is mostly along it, leaves the panel's
 * own scrolling reachable through the grip. A mouse press moves less than either threshold, so
 * pointer drags are unaffected.
 */
export const RESIZE_ACTIVATION_OFFSET = 6;
export const RESIZE_FAIL_OFFSET = 12;

export type ResizeEdge = "left" | "right";

/** The panel edge the handle resizes, or the divider it drags. */
export type ResizeHandlePlacement = `${ResizeEdge}-edge` | "column-divider" | "row-divider";

export interface ResizeHandleGeometry {
  /** Distance from the placement's line to the near side of the hit area; negative hangs past it. */
  offset: number;
  /** Across the line. */
  thickness: number;
}

export interface TouchResizeHandleGeometry extends ResizeHandleGeometry {
  /** Along the line. */
  length: number;
}

function isDivider(placement: ResizeHandlePlacement): boolean {
  return placement === "column-divider" || placement === "row-divider";
}

/** A mouse's hit area, which runs the line's full length. */
export function resolvePointerHandleGeometry(
  placement: ResizeHandlePlacement,
  { scrollbarOnEdge = false }: { scrollbarOnEdge?: boolean } = {},
): ResizeHandleGeometry {
  if (isDivider(placement)) {
    return { offset: -DIVIDER_HANDLE_WIDTH / 2, thickness: DIVIDER_HANDLE_WIDTH };
  }
  return {
    offset: 0,
    thickness: scrollbarOnEdge ? SCROLLBAR_EDGE_HANDLE_WIDTH : POINTER_HANDLE_WIDTH,
  };
}

/** A finger's hit area, a target part way along the line. */
export function resolveTouchHandleGeometry(
  placement: ResizeHandlePlacement,
): TouchResizeHandleGeometry {
  return {
    offset: isDivider(placement) ? -TOUCH_HANDLE_WIDTH / 2 : 0,
    thickness: TOUCH_HANDLE_WIDTH,
    length: TOUCH_HANDLE_HEIGHT,
  };
}

export function resizeEdgeOffset(edge: ResizeEdge, width: number, dragWidth: number) {
  "worklet";
  return edge === "right" ? dragWidth - width : width - dragWidth;
}
