import type { OutputMute, OutputMuteLease } from "./output-mute.types";

export const DEFAULT_RELEASE_SETTLE_TIMEOUT_MS = 250;

export const NOOP_OUTPUT_MUTE_LEASE: OutputMuteLease = {
  release: async () => {},
};

async function settleWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shared desired-state output mute reconciler for desktop clients (Electron & GPUI).
 *
 * Tracks active leases locally, coalesces same-turn acquire->release into zero host calls,
 * serializes host transitions without spin-looping on failure, and bounds release settlement.
 */
export function createDesiredOutputMute(options: {
  isSupported: () => boolean;
  apply: (desiredMuted: boolean) => Promise<void>;
  releaseTimeoutMs?: number;
}): OutputMute {
  const releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_SETTLE_TIMEOUT_MS;
  const activeLeases = new Set<symbol>();
  let appliedMuted = false;
  let pendingConverge: Promise<void> | null = null;

  async function converge(): Promise<void> {
    try {
      // Wait one microtask so rapid same-turn acquire->release coalesces to zero host calls.
      await Promise.resolve();

      while (activeLeases.size > 0 !== appliedMuted) {
        const target = activeLeases.size > 0;
        try {
          await options.apply(target);
          appliedMuted = target;
        } catch {
          // Output mute is best-effort; never interrupt dictation or spin-loop on host errors.
          if (!target) {
            appliedMuted = false;
          }
          if (activeLeases.size > 0 === target) {
            break;
          }
        }
      }
    } finally {
      // Clear synchronously before resolving so a caller waking on this promise starts a fresh loop.
      pendingConverge = null;
    }
  }

  function scheduleConverge(): Promise<void> {
    pendingConverge ??= converge();
    return pendingConverge;
  }

  return {
    get isSupported() {
      return options.isSupported();
    },
    acquire() {
      if (!options.isSupported()) {
        return NOOP_OUTPUT_MUTE_LEASE;
      }
      const token = Symbol("output-mute-lease");
      activeLeases.add(token);
      void scheduleConverge();

      let released = false;
      let releasePromise: Promise<void> | null = null;
      return {
        release() {
          if (!released) {
            released = true;
            activeLeases.delete(token);
            if (activeLeases.size > 0) {
              releasePromise = Promise.resolve();
            } else {
              releasePromise = settleWithTimeout(scheduleConverge(), releaseTimeoutMs);
            }
          }
          return releasePromise ?? Promise.resolve();
        },
      };
    },
  };
}
