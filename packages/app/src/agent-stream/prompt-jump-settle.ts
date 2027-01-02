export interface PromptJumpSettleViewport {
  /** How far the target still has to scroll; null while it cannot be measured. */
  measureDistance(messageId: string): number | null;
  scrollTowardTarget(messageId: string, distance: number): void;
  /**
   * True when an earlier scroll request has not moved the viewport yet, so this frame waits
   * instead of replacing that request or spending the settle frame budget.
   */
  isScrollPending?(): boolean;
  /**
   * True when the scroll cannot go further down, so a target still below it never arrives. Omitted
   * when the measured distance only counts what can still be scrolled.
   */
  isAtScrollEnd?(): boolean;
  /** Omitted when the owner sees the user take over and cancels the jump itself. */
  subscribeToUserIntent?(listener: () => void): () => void;
}

export interface PromptJumpSettleController {
  start(messageId: string): void;
  cancel(): void;
  isActive(): boolean;
}

export const PROMPT_JUMP_POSITION_TOLERANCE_PX = 1;
const REQUIRED_STABLE_FRAMES = 2;
const FRAME_BUDGET = 24;
// Safely above LegendList's 800 ms IMPERATIVE_SCROLL_SETTLE_MAX_WAIT_MS at both 60 Hz and 120 Hz
// so a stuck scroll promise cannot spin rAF forever or leave isJumpSettling wedged true.
const MAX_PENDING_FRAMES = 120;
export const PROMPT_JUMP_TOP_INSET_PX = 8;

export function createPromptJumpSettleController(input: {
  viewport: PromptJumpSettleViewport;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (frameId: number) => void;
  onActiveChange?: (active: boolean) => void;
}): PromptJumpSettleController {
  let activeMessageId: string | null = null;
  let frameId: number | null = null;
  let sampledFrames = 0;
  let pendingFrames = 0;
  let stableFrames = 0;
  let unsubscribeFromUserIntent: (() => void) | null = null;

  function reset(): boolean {
    const wasActive = activeMessageId !== null;
    if (frameId !== null) input.cancelFrame(frameId);
    unsubscribeFromUserIntent?.();
    activeMessageId = null;
    frameId = null;
    sampledFrames = 0;
    pendingFrames = 0;
    stableFrames = 0;
    unsubscribeFromUserIntent = null;
    return wasActive;
  }

  function finish(): void {
    if (reset()) input.onActiveChange?.(false);
  }

  function scheduleNextFrame(): void {
    frameId = input.requestFrame(tick);
  }

  function tick(): void {
    frameId = null;
    const messageId = activeMessageId;
    if (messageId === null) return;

    if (input.viewport.isScrollPending?.()) {
      pendingFrames += 1;
      if (pendingFrames >= MAX_PENDING_FRAMES) {
        finish();
        return;
      }
      scheduleNextFrame();
      return;
    }
    pendingFrames = 0;

    sampledFrames += 1;
    const distance = input.viewport.measureDistance(messageId);
    if (distance !== null) {
      if (Math.abs(distance) <= PROMPT_JUMP_POSITION_TOLERANCE_PX) {
        stableFrames += 1;
        if (stableFrames >= REQUIRED_STABLE_FRAMES) {
          finish();
          return;
        }
      } else {
        stableFrames = 0;
        input.viewport.scrollTowardTarget(messageId, distance);
        const remaining = input.viewport.measureDistance(messageId) ?? 0;
        if (remaining > PROMPT_JUMP_POSITION_TOLERANCE_PX && input.viewport.isAtScrollEnd?.()) {
          finish();
          return;
        }
      }
    }

    if (sampledFrames >= FRAME_BUDGET) {
      finish();
      return;
    }
    scheduleNextFrame();
  }

  return {
    start(messageId) {
      const wasActive = reset();
      activeMessageId = messageId;
      unsubscribeFromUserIntent = input.viewport.subscribeToUserIntent?.(finish) ?? null;
      if (!wasActive) input.onActiveChange?.(true);
      scheduleNextFrame();
    },
    cancel: finish,
    isActive() {
      return activeMessageId !== null;
    },
  };
}
