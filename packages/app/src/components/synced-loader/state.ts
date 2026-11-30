export const SYNCED_LOADER_DURATION_MS = 950;
export const SYNCED_LOADER_DOT_COUNT = 6;

const SYNCED_LOADER_OPACITY_STATES = [
  [1, 0, 0.78, 0, 0.56, 0.34],
  [0.78, 1, 0.56, 0, 0.34, 0],
  [0.56, 0.78, 0.34, 1, 0, 0],
  [0.34, 0.56, 0, 0.78, 0, 1],
  [0, 0.34, 0, 0.56, 1, 0.78],
  [0, 0, 1, 0.34, 0.78, 0.56],
] as const;

// The frame a loader rests on when it is not moving.
export const SYNCED_LOADER_RESTING_STEP = 0;

export function getSyncedLoaderStep(nowMs: number): number {
  const elapsedMs = nowMs % SYNCED_LOADER_DURATION_MS;
  return Math.floor((elapsedMs * SYNCED_LOADER_DOT_COUNT) / SYNCED_LOADER_DURATION_MS);
}

/** How long after `nowMs` the loader shows its next step. Always at least a millisecond. */
export function getSyncedLoaderStepRemainingMs(nowMs: number): number {
  const elapsedMs = nowMs % SYNCED_LOADER_DURATION_MS;
  const nextStepAtMs =
    ((getSyncedLoaderStep(nowMs) + 1) * SYNCED_LOADER_DURATION_MS) / SYNCED_LOADER_DOT_COUNT;
  return Math.max(1, Math.ceil(nextStepAtMs - elapsedMs));
}

export function getSyncedLoaderDotOpacity(step: number, dot: number): number {
  return SYNCED_LOADER_OPACITY_STATES[step]?.[dot] ?? 0;
}
