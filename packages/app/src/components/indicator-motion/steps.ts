/**
 * How long a stepped indicator holds each position: thirty positions a second.
 *
 * A window is drawn again every time something in it moves, and two indicators only share a frame
 * when their steps turn over at the same instant. Every stepped indicator moves on this one grid,
 * counted from the same origin, so a ring and a shimmer on screen together still cost thirty frames
 * a second.
 */
export const INDICATOR_STEP_MS = 1000 / 30;

/** The whole number of indicator steps closest to `periodMs`, and never fewer than one. */
export function getIndicatorSteps(periodMs: number): number {
  return Math.max(1, Math.round(periodMs / INDICATOR_STEP_MS));
}
