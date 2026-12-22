import { useCallback, useEffect, useMemo, useState } from "react";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import {
  findMountedWindowStart,
  findViewportTailWindowStart,
  getMountedRecentStreamItems,
  type InitialTailSlice,
} from "./history-window";

// Callers reveal a message, not a row: an assistant message is several block rows and
// the window has to open at the first of them.
function findMessageRowIndex(items: StreamItem[], messageId: string): number {
  return items.findIndex((item) => getStreamItemMessageId(item) === messageId);
}

function findEarlierHistoryWindowStart(input: {
  items: StreamItem[];
  start: number;
  itemId: string | undefined;
}): number {
  const targetIndex = input.itemId ? findMessageRowIndex(input.items, input.itemId) : -1;
  const targetStart = targetIndex >= 0 && targetIndex < input.start ? targetIndex : input.start;
  if (!input.itemId) {
    return findMountedWindowStart({
      items: input.items.slice(0, targetStart),
      minMountedCount: getMountedRecentStreamItems(),
    });
  }
  return findMountedWindowStart({
    items: input.items.slice(0, targetStart + 1),
    minMountedCount: 1,
  });
}

interface HistoryWindow {
  // The first mounted row, by id so appends and prepends leave it in place. Null mounts every row.
  boundaryItemId: string | null;
  // Where a window that opened on a slice has still to expand to.
  owed: { boundaryItemId: string | null } | null;
}

function boundaryAt(items: StreamItem[], start: number): string | null {
  return start === 0 ? null : (items[start]?.id ?? null);
}

function findBoundaryIndex(items: StreamItem[], boundaryItemId: string | null): number {
  return boundaryItemId === null ? 0 : items.findIndex((item) => item.id === boundaryItemId);
}

function openHistoryWindow(input: {
  items: StreamItem[];
  mountedStart: number;
  initialTailSlice: InitialTailSlice | null;
}): HistoryWindow {
  const { items, mountedStart, initialTailSlice } = input;
  const start = initialTailSlice
    ? findViewportTailWindowStart({ items, floorStart: mountedStart, ...initialTailSlice })
    : mountedStart;
  return {
    boundaryItemId: boundaryAt(items, start),
    owed: start > mountedStart ? { boundaryItemId: boundaryAt(items, mountedStart) } : null,
  };
}

export function useStreamHistoryWindow(input: {
  items: StreamItem[];
  loadRemoteOlder: () => boolean | Promise<boolean>;
  initialTailSlice?: InitialTailSlice | null;
}) {
  const { items, loadRemoteOlder, initialTailSlice = null } = input;
  const mountedStart = useMemo(
    () => findMountedWindowStart({ items, minMountedCount: getMountedRecentStreamItems() }),
    [items],
  );
  const [storedWindow, setWindow] = useState<HistoryWindow | null>(null);
  let window = storedWindow;
  // Opened while rendering, so rows that arrive after the list are sliced from their first commit.
  if (window === null && items.length > 0) {
    window = openHistoryWindow({ items, mountedStart, initialTailSlice });
    setWindow(window);
  }
  const boundaryItemId = window?.boundaryItemId ?? null;
  const boundaryIndex = useMemo(
    () => findBoundaryIndex(items, boundaryItemId),
    [boundaryItemId, items],
  );
  // A replacement can remove the boundary row. The window then restarts at the recent rows.
  const isBoundaryLost = boundaryIndex < 0;
  const start = isBoundaryLost ? mountedStart : boundaryIndex;

  useEffect(() => {
    if (!isBoundaryLost) return;
    setWindow({ boundaryItemId: boundaryAt(items, mountedStart), owed: null });
  }, [isBoundaryLost, items, mountedStart]);

  const expandOwedRows = useCallback(() => {
    setWindow((current) =>
      current?.owed ? { boundaryItemId: current.owed.boundaryItemId, owed: null } : current,
    );
  }, []);
  const owed = window?.owed ?? null;

  const revealLoadedHistory = useCallback(
    (itemId?: string): boolean => {
      const targetIndex = itemId ? findMessageRowIndex(items, itemId) : -1;
      if (start === 0 || (itemId !== undefined && (targetIndex < 0 || targetIndex >= start))) {
        return false;
      }
      const nextStart = findEarlierHistoryWindowStart({ items, start, itemId });
      if (nextStart === start) {
        return false;
      }
      const stillOwes = owed !== null && nextStart > findBoundaryIndex(items, owed.boundaryItemId);
      setWindow({
        boundaryItemId: items[nextStart]?.id ?? null,
        owed: stillOwes ? owed : null,
      });
      return true;
    },
    [items, owed, start],
  );
  const loadOlder = useCallback(async (): Promise<boolean> => {
    return revealLoadedHistory() || (await loadRemoteOlder());
  }, [loadRemoteOlder, revealLoadedHistory]);

  return {
    start,
    hasLocalHistory: start > 0,
    /** Mounts the rest of the window. Null once nothing is owed. */
    expandInitialTail: owed ? expandOwedRows : null,
    revealLoadedHistory,
    loadOlder,
  };
}
