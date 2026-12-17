export interface HistoryStartSettleScheduler {
  schedule(): void;
  cancel(): void;
}

export function createHistoryStartSettleScheduler(input: {
  settleFrames: number;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (id: number) => void;
  isSettling: () => boolean;
  isLoading: () => boolean;
  onFrame?: () => void;
  /** Return false to request another settle pass while still settling. */
  onSettle: () => boolean | void;
}): HistoryStartSettleScheduler {
  let frameId: number | null = null;
  let remainingFrames = 0;
  let run = 0;

  const tick = () => {
    input.onFrame?.();
    if (!input.isSettling()) {
      frameId = null;
      remainingFrames = 0;
      return;
    }
    if (input.isLoading() || remainingFrames > 0) {
      if (!input.isLoading()) {
        remainingFrames -= 1;
      }
      frameId = input.requestFrame(tick);
      return;
    }
    frameId = null;
    const currentRun = run;
    const applied = input.onSettle();
    if (applied === false && run === currentRun && frameId === null && input.isSettling()) {
      remainingFrames = input.settleFrames;
      frameId = input.requestFrame(tick);
    }
  };

  return {
    schedule() {
      if (frameId !== null) {
        return;
      }
      run += 1;
      remainingFrames = input.settleFrames;
      frameId = input.requestFrame(tick);
    },
    cancel() {
      if (frameId !== null) {
        input.cancelFrame(frameId);
      }
      frameId = null;
      remainingFrames = 0;
      run += 1;
    },
  };
}
