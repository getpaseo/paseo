import {
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";

/** Generous vertical overshoot above the top pill before scrubbing off the top cancels. */
export const PILL_TOP_OVERSHOOT = 24;

/**
 * Pure UI-thread hit test for the floating pills stacked above the mobile `+` button.
 *
 * Coordinates `(x, y)` are in the `+` button's local coordinate frame:
 * - `(0, 0)` is the top-left corner of `+`
 * - `(FLOATING_CONTROL_SIZE, FLOATING_CONTROL_SIZE)` is the bottom-right corner of `+`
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
}): number {
  "worklet";
  const { x, y, pillCount, maxPillWidth } = input;
  if (pillCount <= 0) return -1;

  const corridorRight = FLOATING_CONTROL_SIZE + FLOATING_RAIL;
  const corridorLeft = FLOATING_CONTROL_SIZE - maxPillWidth - FLOATING_RAIL;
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
