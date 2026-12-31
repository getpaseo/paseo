export interface PromptJumpSettleViewport {
  /** How far the target still has to scroll; null while it cannot be measured. */
  measureDistance(messageId: string): number | null;
  scrollTowardTarget(messageId: string, distance: number): void;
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

const POSITION_TOLERANCE_PX = 1;
const REQUIRED_STABLE_FRAMES = 2;
const FRAME_BUDGET = 24;
export const PROMPT_JUMP_TOP_INSET_PX = 8;

export function createPromptJumpSettleController(input: {
  viewport: PromptJumpSettleViewport;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (frameId: number) => void;
}): PromptJumpSettleController {
  let activeMessageId: string | null = null;
  let frameId: number | null = null;
  let sampledFrames = 0;
  let stableFrames = 0;
  let unsubscribeFromUserIntent: (() => void) | null = null;

  function finish(): void {
    if (frameId !== null) input.cancelFrame(frameId);
    unsubscribeFromUserIntent?.();
    activeMessageId = null;
    frameId = null;
    sampledFrames = 0;
    stableFrames = 0;
    unsubscribeFromUserIntent = null;
  }

  function scheduleNextFrame(): void {
    frameId = input.requestFrame(tick);
  }

  function tick(): void {
    frameId = null;
    const messageId = activeMessageId;
    if (messageId === null) return;

    sampledFrames += 1;
    const distance = input.viewport.measureDistance(messageId);
    if (distance !== null) {
      if (Math.abs(distance) <= POSITION_TOLERANCE_PX) {
        stableFrames += 1;
        if (stableFrames >= REQUIRED_STABLE_FRAMES) {
          finish();
          return;
        }
      } else {
        stableFrames = 0;
        input.viewport.scrollTowardTarget(messageId, distance);
        const remaining = input.viewport.measureDistance(messageId) ?? 0;
        if (remaining > POSITION_TOLERANCE_PX && input.viewport.isAtScrollEnd?.()) {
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
      finish();
      activeMessageId = messageId;
      unsubscribeFromUserIntent = input.viewport.subscribeToUserIntent?.(finish) ?? null;
      scheduleNextFrame();
    },
    cancel: finish,
    isActive() {
      return activeMessageId !== null;
    },
  };
}
