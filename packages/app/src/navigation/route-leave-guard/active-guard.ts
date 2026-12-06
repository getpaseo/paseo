export interface RouteLeaveGuard {
  isDirty: () => boolean;
  confirmDiscard: () => Promise<boolean>;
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
  return guard?.isDirty() ? guard.confirmDiscard() : undefined;
}
