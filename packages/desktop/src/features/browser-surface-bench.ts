// PERF-01 pane-switch bench primitives.
//
// This module only COLLECTS and SUMMARIZES frame samples. It performs no
// switch itself and makes no latency claim: somebody running the real
// Electron dev build must drive the resident-webview A->B->A switches,
// inject the probe below into the guest/renderer, and copy the emitted raw
// JSON into the phase baseline. Importing this file measures nothing.

export const SURFACE_LONG_FRAME_THRESHOLD_MS = 50;

export interface SurfaceSwitchSample {
  readonly switchIndex: number;
  readonly timeToPaintMs: number;
  readonly longFrames: number;
  readonly framesObserved: number;
}

export interface SurfaceSwitchSummary {
  readonly sampleCount: number;
  readonly medianTimeToPaintMs: number;
  readonly p95TimeToPaintMs: number;
  readonly totalLongFrames: number;
  readonly totalFramesObserved: number;
  readonly longFrameRate: number;
}

export interface SurfaceFrameProbeResult {
  readonly framesObserved: number;
  readonly longFrames: number;
  readonly frameDeltasMs: readonly number[];
}

interface SurfaceFrameProbeDependencies {
  requestAnimationFrame(callback: (timeMs: number) => void): unknown;
  now(): number;
}

export interface SurfaceFrameProbeHandle {
  stop(): SurfaceFrameProbeResult;
}

function validateSample(sample: SurfaceSwitchSample): void {
  if (!Number.isFinite(sample.timeToPaintMs) || sample.timeToPaintMs < 0) {
    throw new RangeError(`Invalid timeToPaintMs for switch ${sample.switchIndex}`);
  }
  if (!Number.isInteger(sample.longFrames) || sample.longFrames < 0) {
    throw new RangeError(`Invalid longFrames for switch ${sample.switchIndex}`);
  }
  if (!Number.isInteger(sample.framesObserved) || sample.framesObserved < 0) {
    throw new RangeError(`Invalid framesObserved for switch ${sample.switchIndex}`);
  }
}

function percentileNearestRank(sortedAscending: readonly number[], percentile: number): number {
  const rank = Math.max(1, Math.ceil((percentile / 100) * sortedAscending.length));
  return sortedAscending[rank - 1] as number;
}

function median(sortedAscending: readonly number[]): number {
  const middle = Math.floor(sortedAscending.length / 2);
  if (sortedAscending.length % 2 === 1) {
    return sortedAscending[middle] as number;
  }
  return ((sortedAscending[middle - 1] as number) + (sortedAscending[middle] as number)) / 2;
}

/**
 * Deterministic median/p95 summary over caller-collected switch samples.
 * Returns null for an empty sample set; never invents a value for one.
 */
export function summarizeSurfaceSwitchSamples(
  samples: readonly SurfaceSwitchSample[],
): SurfaceSwitchSummary | null {
  if (samples.length === 0) {
    return null;
  }
  for (const sample of samples) {
    validateSample(sample);
  }
  const sortedTimes = samples.map((sample) => sample.timeToPaintMs).sort((a, b) => a - b);
  const totalLongFrames = samples.reduce((sum, sample) => sum + sample.longFrames, 0);
  const totalFramesObserved = samples.reduce((sum, sample) => sum + sample.framesObserved, 0);
  return {
    sampleCount: samples.length,
    medianTimeToPaintMs: median(sortedTimes),
    p95TimeToPaintMs: percentileNearestRank(sortedTimes, 95),
    totalLongFrames,
    totalFramesObserved,
    longFrameRate: totalFramesObserved === 0 ? 0 : totalLongFrames / totalFramesObserved,
  };
}

/**
 * Starts a requestAnimationFrame probe in the context it is given (renderer
 * or guest via executeJavaScript). The caller owns the switch timing: record
 * performance.now() around the switch in the same context, then stop the
 * probe and pair the timestamps into SurfaceSwitchSamples.
 */
export function startSurfaceFrameProbe(
  dependencies: SurfaceFrameProbeDependencies,
): SurfaceFrameProbeHandle {
  const frameDeltasMs: number[] = [];
  let lastTimeMs: number | null = null;
  let stopped = false;
  const onFrame = (timeMs: number) => {
    if (stopped) {
      return;
    }
    if (lastTimeMs !== null) {
      frameDeltasMs.push(timeMs - lastTimeMs);
    }
    lastTimeMs = timeMs;
    dependencies.requestAnimationFrame(onFrame);
  };
  lastTimeMs = dependencies.now();
  dependencies.requestAnimationFrame(onFrame);
  return {
    stop(): SurfaceFrameProbeResult {
      stopped = true;
      return {
        framesObserved: frameDeltasMs.length,
        longFrames: frameDeltasMs.filter((delta) => delta > SURFACE_LONG_FRAME_THRESHOLD_MS).length,
        frameDeltasMs: [...frameDeltasMs],
      };
    },
  };
}

/**
 * Self-contained probe script for executeJavaScript in a guest page: runs
 * the same rAF accounting for `durationMs` and resolves with the raw frame
 * deltas. It observes frames only; it does not drive or time any switch.
 */
export function buildSurfaceFrameProbeScript(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new RangeError(`Invalid probe durationMs: ${durationMs}`);
  }
  return [
    "new Promise((resolve) => {",
    `  const thresholdMs = ${SURFACE_LONG_FRAME_THRESHOLD_MS};`,
    `  const durationMs = ${Math.round(durationMs)};`,
    "  const frameDeltasMs = [];",
    "  let lastTimeMs = performance.now();",
    "  let stopped = false;",
    "  const onFrame = (timeMs) => {",
    "    if (stopped) return;",
    "    frameDeltasMs.push(timeMs - lastTimeMs);",
    "    lastTimeMs = timeMs;",
    "    requestAnimationFrame(onFrame);",
    "  };",
    "  requestAnimationFrame(onFrame);",
    "  setTimeout(() => {",
    "    stopped = true;",
    "    resolve({",
    "      framesObserved: frameDeltasMs.length,",
    "      longFrames: frameDeltasMs.filter((delta) => delta > thresholdMs).length,",
    "      frameDeltasMs,",
    "    });",
    "  }, durationMs);",
    "})",
  ].join("\n");
}

/** Emits the raw samples plus summary as JSON for copying into a baseline. */
export function surfaceBenchResultToJson(samples: readonly SurfaceSwitchSample[]): string {
  return JSON.stringify({ samples, summary: summarizeSurfaceSwitchSamples(samples) }, null, 2);
}
