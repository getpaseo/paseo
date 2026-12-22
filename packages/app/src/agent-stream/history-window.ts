import type { StreamItem } from "@/types/stream";
import { COMPACT_ROW_HEIGHT, estimateInitialStreamItemHeight } from "./initial-row-estimate";
import { continuesTurn } from "./turn-membership";

export const DEFAULT_MOUNTED_RECENT_STREAM_ITEMS = 20;

/** What a list's first frame has to fill, so it can open on fewer rows than the mounted window. */
export interface InitialTailSlice {
  targetHeight: number;
  columnWidth: number;
}

type MountedRecentStreamItemsE2ETestGlobals = typeof globalThis & {
  __PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS?: unknown;
};

function readPositiveIntegerOverride(value: unknown): number | null {
  if (!Number.isFinite(value)) {
    return null;
  }
  const normalized = Math.trunc(value as number);
  return normalized > 0 ? normalized : null;
}

export function getMountedRecentStreamItems(): number {
  const override = readPositiveIntegerOverride(
    (globalThis as MountedRecentStreamItemsE2ETestGlobals)
      .__PASEO_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS,
  );
  return override ?? DEFAULT_MOUNTED_RECENT_STREAM_ITEMS;
}

export function findMountedWindowStart(input: {
  items: StreamItem[];
  minMountedCount: number;
  // Caps how far turn alignment may rewind. History paging and the replica
  // cache omit it and still keep a whole turn.
  maxMountedCount?: number;
}): number {
  const { items, minMountedCount } = input;
  if (items.length <= minMountedCount) {
    return 0;
  }

  const mountedLimit =
    input.maxMountedCount === undefined
      ? items.length
      : Math.max(minMountedCount, input.maxMountedCount);
  const earliestStart = Math.max(0, items.length - mountedLimit);
  let startIndex = Math.max(items.length - minMountedCount, 0);
  while (startIndex > earliestStart && continuesTurn(items[startIndex - 1], items[startIndex])) {
    startIndex -= 1;
  }
  return startIndex;
}

/**
 * Where a list opens so its first frame mounts no more rows than the viewport needs. Walks back from
 * the newest row until the estimated heights reach `targetHeight`, never past `floorStart`. There is
 * no row cap: a chat ending in compact rows needs many of them to fill the viewport.
 */
export function findViewportTailWindowStart(input: {
  items: readonly StreamItem[];
  floorStart: number;
  targetHeight: number;
  columnWidth: number;
  // One overestimated row alone could leave the viewport short.
  minItems?: number;
}): number {
  const { items, floorStart, targetHeight, columnWidth, minItems = 2 } = input;
  if (items.length <= floorStart + minItems) {
    return floorStart;
  }
  let height = 0;
  let start = items.length;
  while (start > floorStart && (items.length - start < minItems || height < targetHeight)) {
    start -= 1;
    // A row with no estimate counts as compact: guessing low mounts a spare row, guessing high
    // leaves the viewport short.
    height += estimateInitialStreamItemHeight(items[start], columnWidth) ?? COMPACT_ROW_HEIGHT;
  }
  // The top row's spacing depends on a neighbour of the same kind, so keep that neighbour with it.
  if (start > floorStart && items[start - 1]?.kind === items[start]?.kind) {
    start -= 1;
  }
  return start;
}
