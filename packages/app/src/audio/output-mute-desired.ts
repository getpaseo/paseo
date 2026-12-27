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
 * Shared lease-tracking adapter for desktop clients (Electron & GPUI).
 *
 * Tracks active leases per renderer so overlapping acquisitions notify the host
 * only on `0 -> 1` and `1 -> 0` transitions, swallows host errors so dictation is
 * never interrupted, and bounds `release()` settlement. Serial scheduling and OS
 * reconciliation live solely in the host (`packages/desktop` main process on
 * Electron; the dedicated worker thread in `@react-native-gpui/system` on GPUI).
 */
export function createDesiredOutputMute(options: {
  isSupported: () => boolean;
  apply: (desiredMuted: boolean) => Promise<void>;
  releaseTimeoutMs?: number;
}): OutputMute {
  const releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_SETTLE_TIMEOUT_MS;
  const activeLeases = new Set<symbol>();

  async function notifyHost(desiredMuted: boolean): Promise<void> {
    try {
      await options.apply(desiredMuted);
    } catch {
      // Output mute is best-effort; never interrupt dictation when the host fails.
    }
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
      const wasEmpty = activeLeases.size === 0;
      activeLeases.add(token);
      if (wasEmpty) {
        void notifyHost(true);
      }

      let released = false;
      let releasePromise: Promise<void> | null = null;
      return {
        release() {
          if (!released) {
            released = true;
            activeLeases.delete(token);
            releasePromise =
              activeLeases.size > 0
                ? Promise.resolve()
                : settleWithTimeout(notifyHost(false), releaseTimeoutMs);
          }
          return releasePromise ?? Promise.resolve();
        },
      };
    },
  };
}
