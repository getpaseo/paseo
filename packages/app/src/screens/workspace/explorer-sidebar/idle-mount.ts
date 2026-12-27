export interface ExplorerIdleMountInput {
  isSwitchActive: () => boolean;
  subscribeSwitch: (listener: () => void) => () => void;
  requestIdle: (callback: () => void) => number;
  cancelIdle: (handle: number) => void;
  onReady: () => void;
}

/**
 * Schedules the hidden Explorer's idle preview mount without polling `requestIdleCallback` while
 * a workspace switch is active. If a switch is in flight now or begins before the idle callback
 * fires, waits on the switch activity subscription and schedules once the switch ends.
 */
export function scheduleExplorerIdleMount(input: ExplorerIdleMountInput): () => void {
  let cancelled = false;
  let idleHandle: number | null = null;
  let unsubscribeSwitch: (() => void) | null = null;

  const clearIdle = () => {
    if (idleHandle !== null) {
      input.cancelIdle(idleHandle);
      idleHandle = null;
    }
  };

  const clearSwitch = () => {
    if (unsubscribeSwitch) {
      unsubscribeSwitch();
      unsubscribeSwitch = null;
    }
  };

  const schedule = () => {
    if (cancelled) return;
    if (input.isSwitchActive()) {
      if (!unsubscribeSwitch) {
        unsubscribeSwitch = input.subscribeSwitch(() => {
          if (!input.isSwitchActive()) {
            clearSwitch();
            schedule();
          }
        });
      }
      return;
    }
    clearSwitch();
    if (idleHandle !== null) return;
    idleHandle = input.requestIdle(() => {
      idleHandle = null;
      if (cancelled) return;
      if (input.isSwitchActive()) {
        schedule();
        return;
      }
      input.onReady();
    });
  };

  schedule();
  return () => {
    cancelled = true;
    clearIdle();
    clearSwitch();
  };
}
