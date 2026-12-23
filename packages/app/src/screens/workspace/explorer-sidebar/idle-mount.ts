export interface ExplorerIdleMountInput {
  isSwitchActive: () => boolean;
  subscribeSwitch: (listener: () => void) => () => void;
  requestIdle: (callback: () => void) => number;
  cancelIdle: (handle: number) => void;
  onReady: () => void;
}

const PREVIEW_DELAY_MS = 1500;

// A second switch can interrupt either the delay or the queued idle callback.
export function scheduleExplorerIdleMount(input: ExplorerIdleMountInput): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleHandle: number | null = null;

  function cancelPending() {
    clearTimeout(timer);
    if (idleHandle !== null) {
      input.cancelIdle(idleHandle);
      idleHandle = null;
    }
  }

  function schedule() {
    cancelPending();
    if (input.isSwitchActive()) return;
    timer = setTimeout(() => {
      idleHandle = input.requestIdle(() => {
        idleHandle = null;
        unsubscribe();
        input.onReady();
      });
    }, PREVIEW_DELAY_MS);
  }

  const unsubscribe = input.subscribeSwitch(schedule);
  schedule();
  return () => {
    unsubscribe();
    cancelPending();
  };
}
