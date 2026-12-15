export const IDLE_INSTALL_SETTLE_MS = 3_000;

export interface IdleInstallSchedulerDeps {
  settleMs?: number;
  isReadyToInstall(): boolean;
  onInstall(): void;
}

export interface IdleInstallScheduler {
  sync(readyNow: boolean): void;
  dispose(): void;
}

/**
 * Waits for a short settle window after active local agents reach 0 before triggering the update
 * install, preventing restarts during brief turn-to-turn handoffs or host directory reconciliation.
 */
export function createIdleInstallScheduler(deps: IdleInstallSchedulerDeps): IdleInstallScheduler {
  const settleMs = deps.settleMs ?? IDLE_INSTALL_SETTLE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function cancelTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    sync(readyNow: boolean): void {
      if (disposed) return;
      if (!readyNow) {
        cancelTimer();
        return;
      }
      if (timer !== null) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (disposed) return;
        if (deps.isReadyToInstall()) {
          deps.onInstall();
        }
      }, settleMs);
    },
    dispose(): void {
      disposed = true;
      cancelTimer();
    },
  };
}
