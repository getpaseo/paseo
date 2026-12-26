export interface HistoryStartSettleScheduler {
  schedule(): void;
  cancel(): void;
}

export type HistoryStartSettleOutcome = "done" | "retry";

export function createHistoryStartSettleScheduler(input: {
  settleFrames: number;
  maxPasses?: number;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (id: number) => void;
  isSettling: () => boolean;
  isLoading: () => boolean;
  onFrame?: () => void;
  onSettle: () => HistoryStartSettleOutcome;
}): HistoryStartSettleScheduler {
  const maxPasses = Math.max(1, input.maxPasses ?? 1);
  let frameId: number | null = null;
  let remainingFrames = 0;
  let passesRemaining = maxPasses;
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
    const outcome = input.onSettle();
    if (
      outcome === "retry" &&
      run === currentRun &&
      frameId === null &&
      input.isSettling() &&
      passesRemaining > 1
    ) {
      passesRemaining -= 1;
      remainingFrames = input.settleFrames;
      frameId = input.requestFrame(tick);
    }
  };

  return {
    schedule() {
      passesRemaining = maxPasses;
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
