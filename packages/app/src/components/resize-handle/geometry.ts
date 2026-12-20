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

export const POINTER_HANDLE_WIDTH = 5;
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
  /** Along the line; `null` stretches the hit area the line's full length. */
  length: number | null;
}

export function resolveResizeHandleGeometry(
  placement: ResizeHandlePlacement,
  finePointer: boolean,
): ResizeHandleGeometry {
  const isDivider = placement === "column-divider" || placement === "row-divider";
  if (finePointer) {
    const thickness = isDivider ? DIVIDER_HANDLE_WIDTH : POINTER_HANDLE_WIDTH;
    return { offset: isDivider ? -thickness / 2 : 0, thickness, length: null };
  }
  return {
    offset: isDivider ? -TOUCH_HANDLE_WIDTH / 2 : 0,
    thickness: TOUCH_HANDLE_WIDTH,
    length: TOUCH_HANDLE_HEIGHT,
  };
}
