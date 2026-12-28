export interface RouteLeaveGuard {
  isDirty: () => boolean;
  confirmDiscard: () => Promise<boolean>;
  /**
   * Follows every `confirmDiscard` that resolved false, once the guard has finished undoing the
   * traversal, or given up, and has none of its own pending. A navigation started before this
   * collides with that traversal, and the browser drops one of the two.
   */
  onStayed?: () => void;
}

let activeGuard: RouteLeaveGuard | null = null;

export function registerActiveRouteLeaveGuard(guard: RouteLeaveGuard | null): () => void {
  activeGuard = guard;
  return () => {
    if (activeGuard === guard) activeGuard = null;
  };
}

export function confirmRouteLeaveIfDirty(): Promise<boolean> | undefined {
  const guard = activeGuard;
  if (!guard?.isDirty()) return undefined;
  return guard.confirmDiscard().then((discard) => {
    // A keyboard visit has no browser popstate traversal to undo before continuing.
    if (!discard) guard.onStayed?.();
    return discard;
  });
}
