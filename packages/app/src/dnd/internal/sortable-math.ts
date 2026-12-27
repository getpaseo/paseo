export interface SortableItemSlot {
  key: string;
  start: number;
  size: number;
}

function sortableSourcePrefix(listId: string): string {
  return `sortable:${listId}:`;
}

/** Single source of truth for a SortableList item's Draggable source ID. */
export function sortableSourceId(listId: string, itemKey: string): string {
  return `${sortableSourcePrefix(listId)}${itemKey}`;
}

/** Whether `sourceId` belongs to a Draggable owned by `listId`. */
export function isSortableSourceForList(sourceId: string | undefined, listId: string): boolean {
  return Boolean(sourceId?.startsWith(sortableSourcePrefix(listId)));
}

/** Single source of truth for a SortableList container's DropZone target ID. */
export function sortableListTargetId(listId: string): string {
  return `sortable-list:${listId}`;
}

/**
 * Returns the insertion boundary index in `[0..slots.length]` for `localPointer`
 * (measured relative to the list container's leading edge along the sort axis).
 */
export function computeInsertionIndex(
  localPointer: number,
  slots: readonly SortableItemSlot[],
): number {
  let insertion = 0;
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (!slot) continue;
    const midpoint = slot.start + slot.size / 2;
    if (localPointer >= midpoint) {
      insertion = i + 1;
    } else {
      break;
    }
  }
  return insertion;
}

/**
 * Converts a boundary insertion index in `[0..count]` to a destination item index in
 * `[0..count - 1]` for an item currently at `activeIndex`.
 */
export function insertionIndexToTargetIndex(
  insertionIndex: number,
  activeIndex: number,
  count: number,
): number {
  if (count <= 1 || activeIndex < 0 || activeIndex >= count) {
    return Math.max(0, activeIndex);
  }
  if (insertionIndex === activeIndex || insertionIndex === activeIndex + 1) {
    return activeIndex;
  }
  const raw = insertionIndex > activeIndex ? insertionIndex - 1 : insertionIndex;
  return Math.max(0, Math.min(count - 1, raw));
}

/**
 * Converts a move `(fromIndex -> toIndex)` into the boundary insertion index `[0..n]`
 * where the insertion indicator should be drawn, or `null` when dropping is a no-op.
 */
export function moveToIndicatorIndex(fromIndex: number, toIndex: number): number | null {
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
    return null;
  }
  return toIndex > fromIndex ? toIndex + 1 : toIndex;
}

/**
 * Computes the destination array index in `[0..slots.length - 1]` for `activeIndex`
 * given `localPointer` (or the dragged item's live leading/trailing bounds) relative to
 * the list container's leading edge.
 * Compares against the original (pre-displacement) slot midpoints so variable-size items
 * never oscillate across frames.
 */
export function computeTargetIndex(
  localPointer: number,
  slots: readonly SortableItemSlot[],
  activeIndex: number,
  activeBounds?: { start: number; end: number },
): number {
  if (slots.length <= 1 || activeIndex < 0 || activeIndex >= slots.length) {
    return Math.max(0, activeIndex);
  }
  const forwardProbe = activeBounds ? activeBounds.end : localPointer;
  const backwardProbe = activeBounds ? activeBounds.start : localPointer;
  let target = activeIndex;
  for (let i = activeIndex + 1; i < slots.length; i += 1) {
    const slot = slots[i];
    if (!slot) continue;
    if (forwardProbe >= slot.start + slot.size / 2) {
      target = i;
    } else {
      break;
    }
  }
  for (let i = activeIndex - 1; i >= 0; i -= 1) {
    const slot = slots[i];
    if (!slot) continue;
    if (backwardProbe <= slot.start + slot.size / 2) {
      target = i;
    } else {
      break;
    }
  }
  return target;
}

function shiftRange(
  result: Map<string, number>,
  slots: readonly SortableItemSlot[],
  startIndex: number,
  endIndex: number,
  delta: number,
): void {
  for (let i = startIndex; i <= endIndex; i += 1) {
    const sibling = slots[i];
    if (sibling) {
      result.set(sibling.key, delta);
    }
  }
}

/**
 * Computes per-item axis translate offsets when moving `fromIndex` to `toIndex`.
 * Accounts for variable item heights/widths and inter-item gaps so displaced siblings
 * land on the exact post-drop layout coordinates.
 */
export function computeSiblingDisplacements(
  slots: readonly SortableItemSlot[],
  fromIndex: number,
  toIndex: number,
  options?: { includeActive?: boolean },
): Map<string, number> {
  const result = new Map<string, number>();
  for (const slot of slots) {
    result.set(slot.key, 0);
  }
  const activeSlot = slots[fromIndex];
  const targetSlot = slots[toIndex];
  if (!activeSlot || !targetSlot || fromIndex === toIndex) {
    return result;
  }

  if (toIndex > fromIndex) {
    const nextSlot = slots[fromIndex + 1];
    const stride = nextSlot ? nextSlot.start - activeSlot.start : activeSlot.size;
    shiftRange(result, slots, fromIndex + 1, toIndex, -stride);
    if (options?.includeActive) {
      result.set(
        activeSlot.key,
        targetSlot.start + targetSlot.size - (activeSlot.start + activeSlot.size),
      );
    }
    return result;
  }

  const prevSlot = slots[fromIndex - 1];
  const stride = prevSlot
    ? activeSlot.start + activeSlot.size - (prevSlot.start + prevSlot.size)
    : activeSlot.size;
  shiftRange(result, slots, toIndex, fromIndex - 1, stride);
  if (options?.includeActive) {
    result.set(activeSlot.key, targetSlot.start - activeSlot.start);
  }
  return result;
}

/**
 * Returns the pixel offset along the sort axis for an insertion indicator at `insertionIndex`
 * in `[0..slots.length]`.
 */
export function computeIndicatorOffset(
  slots: readonly SortableItemSlot[],
  insertionIndex: number,
): number {
  if (slots.length === 0) return 0;
  if (insertionIndex <= 0) {
    return slots[0]?.start ?? 0;
  }
  if (insertionIndex >= slots.length) {
    const last = slots[slots.length - 1];
    return last ? last.start + last.size : 0;
  }
  const prev = slots[insertionIndex - 1];
  const next = slots[insertionIndex];
  if (!prev || !next) return 0;
  const prevEnd = prev.start + prev.size;
  return (prevEnd + next.start) / 2;
}
