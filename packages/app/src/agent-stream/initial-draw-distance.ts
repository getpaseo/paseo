interface InitialDrawDistanceFrames {
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
}

export const INITIAL_NATIVE_STREAM_DRAW_DISTANCE = 100;
export const NATIVE_STREAM_DRAW_DISTANCE = 2000;
const steps = [500, 1000, NATIVE_STREAM_DRAW_DISTANCE];

export function createInitialDrawDistanceExpansion(
  frames: InitialDrawDistanceFrames,
  expand: (distance: number) => void,
) {
  let frame: number | null = null;
  let next: number | undefined;
  let scrolling = false;

  function cancel() {
    if (frame === null) return;
    frames.cancelFrame(frame);
    frame = null;
  }

  function scheduleIfIdle() {
    if (next === undefined || scrolling || frame !== null) return;
    frame = frames.requestFrame(() => {
      frame = frames.requestFrame(() => {
        frame = null;
        const distance = next;
        next = undefined;
        if (distance !== undefined) expand(distance);
      });
    });
  }

  return {
    schedule(current: number) {
      next = steps.find((distance) => distance > current);
      scheduleIfIdle();
      return () => {
        next = undefined;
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
