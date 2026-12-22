interface InitialExpansionFrames {
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
}

/**
 * Runs `expand` two frames after the list becomes eligible, holding off while a gesture owns the
 * viewport. The caller stays eligible only while something is left to expand.
 */
export function createInitialExpansion(frames: InitialExpansionFrames, expand: () => void) {
  let frame: number | null = null;
  let eligible = false;
  let scrolling = false;

  function cancel() {
    if (frame === null) return;
    frames.cancelFrame(frame);
    frame = null;
  }

  function scheduleIfIdle() {
    if (!eligible || scrolling || frame !== null) return;
    frame = frames.requestFrame(() => {
      frame = frames.requestFrame(() => {
        frame = null;
        expand();
      });
    });
  }

  return {
    schedule() {
      eligible = true;
      scheduleIfIdle();
      return () => {
        eligible = false;
        cancel();
      };
    },
    pauseForScroll() {
      scrolling = true;
      cancel();
    },
    resumeAfterScroll() {
      scrolling = false;
      scheduleIfIdle();
    },
  };
}
