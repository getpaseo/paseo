interface RuntimeSchedulerTask {
  readonly id?: number;
}

interface NativeRuntimeScheduler {
  readonly unstable_ImmediatePriority: number;
  unstable_scheduleCallback(priorityLevel: number, callback: () => unknown): RuntimeSchedulerTask;
  unstable_cancelCallback(task: RuntimeSchedulerTask): void;
}

function getNativeRuntimeScheduler(): NativeRuntimeScheduler | null {
  const candidate = (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler;
  if (
    candidate &&
    typeof candidate === "object" &&
    "unstable_ImmediatePriority" in candidate &&
    "unstable_scheduleCallback" in candidate &&
    "unstable_cancelCallback" in candidate
  ) {
    return candidate as NativeRuntimeScheduler;
  }
  return null;
}

/**
 * Schedules `callback` to run in the first JS task after the current commit's task finishes
 * (after Fabric has handed the committed mount transaction to the UI thread) and ahead of
 * NormalPriority passive effects.
 */
export function schedulePostCommitTask(callback: () => void): () => void {
  const runtimeScheduler = getNativeRuntimeScheduler();
  if (runtimeScheduler) {
    const task = runtimeScheduler.unstable_scheduleCallback(
      runtimeScheduler.unstable_ImmediatePriority,
      callback,
    );
    return () => {
      runtimeScheduler.unstable_cancelCallback(task);
    };
  }
  const timer = setTimeout(callback, 0);
  return () => {
    clearTimeout(timer);
  };
}
