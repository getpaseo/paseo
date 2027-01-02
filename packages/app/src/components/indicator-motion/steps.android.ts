/**
 * Android indicator step interval: 15 positions a second.
 *
 * High-DPI Android tablets (e.g. 2800x1980) composite the full window in RenderThread whenever any
 * indicator steps, and OEM governors often hold big cores at low clocks during idle playback.
 * Stepping at 15 Hz halves RenderThread and GPU wakeups while keeping every ring, spinner, and
 * shimmer aligned to one shared frame grid.
 */
export const INDICATOR_STEP_MS = 1000 / 15;

/** The whole number of indicator steps closest to `periodMs`, and never fewer than one. */
export function getIndicatorSteps(periodMs: number): number {
  return Math.max(1, Math.round(periodMs / INDICATOR_STEP_MS));
}
