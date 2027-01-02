/** Maximum delay accepted by 32-bit signed integer `setTimeout` implementations (`2^31 - 1` ms). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Schedules a callback after `delayMs`, chaining hops of at most `MAX_TIMER_DELAY_MS`
 * so delays beyond ~24.85 days never overflow `setTimeout` into an immediate 1ms timer.
 *
 * - `Infinity` never fires and schedules no timer.
 * - Non-positive or `NaN` delays schedule a single `0ms` timer (matching `setTimeout`).
 * - Returns an idempotent cancel function that clears the active hop timer and prevents
 *   any subsequent hop or callback from running.
 */
export function scheduleLongTimeout(callback: () => void, delayMs: number): () => void {
  if (delayMs === Number.POSITIVE_INFINITY) {
    return () => {};
  }

  let remainingMs = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;

  const arm = () => {
    const stepMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    timer = setTimeout(() => {
      timer = null;
      if (cancelled) {
        return;
      }
      remainingMs -= stepMs;
      if (remainingMs <= 0) {
        callback();
        return;
      }
      arm();
    }, stepMs);
  };

  arm();

  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
