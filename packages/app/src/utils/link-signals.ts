/** A signal that aborts with either input. `cleanup` detaches it from signals that outlive the work. */
export function linkSignals(
  parent: AbortSignal,
  child?: AbortSignal,
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  if (!child) return { signal: parent, cleanup: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted || child.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  parent.addEventListener("abort", abort, { once: true });
  child.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      parent.removeEventListener("abort", abort);
      child.removeEventListener("abort", abort);
    },
  };
}
