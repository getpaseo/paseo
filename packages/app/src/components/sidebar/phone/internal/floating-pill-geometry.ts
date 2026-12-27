import {
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";

/** Generous vertical overshoot above the top pill before scrubbing off the top cancels. */
export const PILL_TOP_OVERSHOOT = 24;

export type FloatingPillDirection = "left" | "right";

export interface FloatingPillPlacement {
  readonly direction: FloatingPillDirection;
  readonly horizontalOffset: number;
  readonly pillStackBottom: number;
  readonly maxPillWidth: number;
}

export interface FloatingButtonWindowRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Resolves where the `+` scrub launcher's pill stack and hit-test corridor project so pills always
 * land inside `contentArea`, clear of the system column on both trailing (portrait) and leading
 * (landscape) folded Duo vertical bars, while leaving regular phones unchanged.
 *
 * `verticalBarDirection` comes directly from `@/window-layout` (`useVerticalBarInwardDirection`);
 * `contentArea` provides only the horizontal distances and width bounds.
 */
export function resolveFloatingPillPlacement(input: {
  viewportWidth: number;
  viewportHeight: number;
  contentArea: { readonly x: number; readonly width: number };
  leadingWidth: number;
  bottomSafeArea: number;
  /** Inward direction from an active vertical bar (`"left"` or `"right"`), or `null` on regular phones. */
  verticalBarDirection: FloatingPillDirection | null;
  measuredButtonRect?: FloatingButtonWindowRect | null;
}): FloatingPillPlacement {
  const {
    viewportWidth,
    viewportHeight,
    contentArea,
    leadingWidth,
    bottomSafeArea,
    verticalBarDirection,
    measuredButtonRect,
  } = input;

  const inVerticalBar = verticalBarDirection !== null;
  const direction: FloatingPillDirection = verticalBarDirection ?? "left";

  let containerWidth = viewportWidth;
  if (inVerticalBar) {
    containerWidth = contentArea.width;
  } else if (leadingWidth > 0) {
    containerWidth = Math.min(viewportWidth, leadingWidth);
  }
  const maxPillWidth = Math.max(FLOATING_CONTROL_SIZE, containerWidth - 2 * FLOATING_RAIL);
  const fallbackButtonBottom = bottomSafeArea + FLOATING_GAP;

  if (!inVerticalBar) {
    return {
      direction: "left",
      horizontalOffset: 0,
      pillStackBottom: fallbackButtonBottom + FLOATING_CONTROL_SIZE + FLOATING_GAP,
      maxPillWidth,
    };
  }

  const hasValidMeasuredRect =
    measuredButtonRect != null &&
    measuredButtonRect.width > 0 &&
    measuredButtonRect.height > 0 &&
    measuredButtonRect.y >= 0 &&
    measuredButtonRect.y + measuredButtonRect.height <= viewportHeight;

  if (hasValidMeasuredRect) {
    const measuredButtonBottom = Math.max(
      0,
      viewportHeight - (measuredButtonRect.y + measuredButtonRect.height),
    );
    const horizontalOffset =
      direction === "right"
        ? Math.max(0, contentArea.x + FLOATING_RAIL - measuredButtonRect.x)
        : Math.max(
            0,
            measuredButtonRect.x +
              measuredButtonRect.width -
              (contentArea.x + contentArea.width - FLOATING_RAIL),
          );
    return {
      direction,
      horizontalOffset,
      pillStackBottom: measuredButtonBottom + FLOATING_CONTROL_SIZE + FLOATING_GAP,
      maxPillWidth,
    };
  }

  const trailingColumn = Math.max(0, viewportWidth - (contentArea.x + contentArea.width));
  const columnWidth = direction === "right" ? contentArea.x : trailingColumn;
  return {
    direction,
    horizontalOffset: Math.max(0, (columnWidth + FLOATING_CONTROL_SIZE) / 2) + FLOATING_RAIL,
    pillStackBottom: fallbackButtonBottom + FLOATING_CONTROL_SIZE + FLOATING_GAP,
    maxPillWidth,
  };
}

/**
 * Pure UI-thread hit test for the floating pills stacked above the mobile `+` button.
 *
 * Coordinates `(x, y)` are in the `+` button's local coordinate frame:
 * - `(0, 0)` is the top-left corner of `+`
 * - `(launcherWidth, FLOATING_CONTROL_SIZE)` is the bottom-right corner of `+`
 * - Pills stack vertically above `+` at `y <= -FLOATING_GAP`, indexed `0` (top) to `pillCount - 1` (bottom)
 *
 * Returns the active pill index (`0..pillCount - 1`), or `-1` when over `+`, in the `12pt` gap
 * below the bottom pill, above the top forgiveness band, or outside the horizontal scrub corridor.
 */
export function hitTestFloatingPill(input: {
  x: number;
  y: number;
  pillCount: number;
  maxPillWidth: number;
  direction?: FloatingPillDirection;
  horizontalOffset?: number;
  launcherWidth?: number;
}): number {
  "worklet";
  const { x, y, pillCount, maxPillWidth, direction = "left", horizontalOffset = 0 } = input;
  if (pillCount <= 0) return -1;

  const edge = input.launcherWidth ?? FLOATING_CONTROL_SIZE;
  const corridorLeft =
    direction === "right" ? -FLOATING_RAIL : edge - horizontalOffset - maxPillWidth - FLOATING_RAIL;
  const corridorRight =
    direction === "right" ? horizontalOffset + maxPillWidth + FLOATING_RAIL : edge + FLOATING_RAIL;
  if (x < corridorLeft || x > corridorRight) return -1;

  // Back over `+` or inside the 12pt gap beneath the bottom pill: cancel zone.
  if (y > -FLOATING_GAP) return -1;

  const step = FLOATING_CONTROL_SIZE + FLOATING_GAP;
  const topPillTop = -(FLOATING_GAP + (pillCount - 1) * step + FLOATING_CONTROL_SIZE);
  if (y < topPillTop - PILL_TOP_OVERSHOOT) return -1;

  // Neighboring pill bands meet halfway across each 12pt gap so scrubbing has no dead zone.
  const distanceAboveBottomPillBottom = -FLOATING_GAP - y;
  const fromBottom = Math.floor((distanceAboveBottomPillBottom + FLOATING_GAP / 2) / step);
  const clampedFromBottom = Math.max(0, Math.min(pillCount - 1, fromBottom));
  return pillCount - 1 - clampedFromBottom;
}
