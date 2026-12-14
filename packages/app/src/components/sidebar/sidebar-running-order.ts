import type { SidebarStateBucket } from "@/hooks/sidebar-workspaces-view-model";

export interface RunningWorkspaceOrderMeta {
  statusBucket: SidebarStateBucket;
  statusEnteredAt: Date | null;
  lastUserMessageAt: Date | null;
  createdAt: Date | null;
}

/**
 * When a running workspace started executing. `statusEnteredAt` records the transition into
 * `"running"` and stays stable while a turn streams; hosts or entries without it fall back to
 * `lastUserMessageAt`, then `createdAt`.
 */
export function runningWorkspaceStartTime(entry: RunningWorkspaceOrderMeta): number | null {
  const time = entry.statusEnteredAt ?? entry.lastUserMessageAt ?? entry.createdAt;
  if (!time) return null;
  const ms = time.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Floats `"running"` workspaces to the front of a list, ordered by most recently started first
 * (e.g. a run started 30 minutes ago ranks above one started 1 hour ago). Non-running workspaces
 * keep their existing relative order. Returns the original array reference when the order is
 * already satisfied so memoized callers avoid extra renders.
 */
export function prioritizeRunningWorkspaces<T>(
  items: readonly T[],
  getEntry: (item: T) => RunningWorkspaceOrderMeta | undefined,
): readonly T[] {
  if (items.length <= 1) {
    return items;
  }

  const running: Array<{ item: T; startTime: number | null; index: number }> = [];
  const rest: T[] = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const entry = getEntry(item);
    if (entry?.statusBucket === "running") {
      running.push({ item, startTime: runningWorkspaceStartTime(entry), index });
    } else {
      rest.push(item);
    }
  }

  if (running.length === 0) {
    return items;
  }

  running.sort((left, right) => {
    if (left.startTime !== null && right.startTime !== null && left.startTime !== right.startTime) {
      return right.startTime - left.startTime;
    }
    if (left.startTime !== null && right.startTime === null) return -1;
    if (left.startTime === null && right.startTime !== null) return 1;
    return left.index - right.index;
  });

  const next = [...running.map((entry) => entry.item), ...rest];
  const unchanged = next.every((item, index) => item === items[index]);
  return unchanged ? items : next;
}
