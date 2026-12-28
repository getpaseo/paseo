/**
 * Schedules `callback` in a microtask so it runs strictly after the current commit finishes
 * (after Fabric has handed the committed mount transaction to the UI thread) and strictly ahead of
 * any macrotask, including React's deferred passive-effect flush or inbound WebSocket updates.
 */
export function schedulePostCommitTask(callback: () => void): () => void {
  let cancelled = false;
  queueMicrotask(() => {
    if (cancelled) return;
    callback();
  });
  return () => {
    cancelled = true;
  };
}
