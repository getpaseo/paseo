export interface SortableItemSlot {
  key: string;
  /** Original index in the list's full `data` array; defaults to the slot's array position. */
  index?: number;
  start: number;
  size: number;
}

function slotFullIndex(slot: SortableItemSlot, slotPos: number): number {
  return slot.index ?? slotPos;
}

function findSlotPosition(slots: readonly SortableItemSlot[], fullIndex: number): number {
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (slot && slotFullIndex(slot, i) === fullIndex) {
      return i;
    }
  }
  return -1;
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
 * Returns the insertion boundary index in `[0..totalCount]` for `localPointer`
 * (measured relative to the list container's leading edge along the sort axis).
 * Preserves full-list indices when `slots` is a sparse virtualized window.
 */
export function computeInsertionIndex(
  localPointer: number,
  slots: readonly SortableItemSlot[],
): number {
  if (slots.length === 0) return 0;
  let pos = 0;
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (!slot) continue;
    const midpoint = slot.start + slot.size / 2;
    if (localPointer >= midpoint) {
      pos = i + 1;
    } else {
      break;
    }
  }
  if (pos === 0) {
    const first = slots[0];
    return first ? slotFullIndex(first, 0) : 0;
  }
  if (pos >= slots.length) {
    const last = slots[slots.length - 1];
    return last ? slotFullIndex(last, slots.length - 1) + 1 : slots.length;
  }
  const prev = slots[pos - 1];
  const next = slots[pos];
  if (!prev || !next) {
    return next ? slotFullIndex(next, pos) : pos;
  }
  const prevFull = slotFullIndex(prev, pos - 1);
  const nextFull = slotFullIndex(next, pos);
  if (nextFull > prevFull + 1) {
    const gapMid = (prev.start + prev.size + next.start) / 2;
    return localPointer <= gapMid ? prevFull + 1 : nextFull;
  }
  return nextFull;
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
 * Computes the destination array index in `[0..totalCount - 1]` for `activeIndex`
 * given `localPointer` (or the dragged item's live leading/trailing bounds) relative to
 * the list container's leading edge.
 * Compares against the original (pre-displacement) slot midpoints so variable-size items
 * never oscillate across frames, and preserves original list indices when `slots` is a
 * sparse virtualized measurement window.
 */
export function computeTargetIndex(
  localPointer: number,
  slots: readonly SortableItemSlot[],
  activeIndex: number,
  activeBounds?: { start: number; end: number },
): number {
  const activePos = findSlotPosition(slots, activeIndex);
  if (slots.length <= 1 || activePos < 0) {
    return Math.max(0, activeIndex);
  }
  const forwardProbe = activeBounds ? activeBounds.end : localPointer;
  const backwardProbe = activeBounds ? activeBounds.start : localPointer;
  let target = activeIndex;
  for (let i = activePos + 1; i < slots.length; i += 1) {
    const slot = slots[i];
    if (!slot) continue;
    if (forwardProbe >= slot.start + slot.size / 2) {
      target = slotFullIndex(slot, i);
    } else {
      break;
    }
  }
  for (let i = activePos - 1; i >= 0; i -= 1) {
    const slot = slots[i];
    if (!slot) continue;
    if (backwardProbe <= slot.start + slot.size / 2) {
      target = slotFullIndex(slot, i);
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
 * Accounts for variable item heights/widths, inter-item gaps, and sparse virtualized
 * measurement windows so displaced siblings land on the exact post-drop layout coordinates.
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
  const fromPos = findSlotPosition(slots, fromIndex);
  const toPos = findSlotPosition(slots, toIndex);
  const activeSlot = fromPos >= 0 ? slots[fromPos] : undefined;
  const targetSlot = toPos >= 0 ? slots[toPos] : undefined;
  if (!activeSlot || !targetSlot || fromIndex === toIndex) {
    return result;
  }

  if (toPos > fromPos) {
    const nextSlot = slots[fromPos + 1];
    const stride =
      nextSlot && slotFullIndex(nextSlot, fromPos + 1) === fromIndex + 1
        ? nextSlot.start - activeSlot.start
        : activeSlot.size;
    shiftRange(result, slots, fromPos + 1, toPos, -stride);
    if (options?.includeActive) {
      result.set(
        activeSlot.key,
        targetSlot.start + targetSlot.size - (activeSlot.start + activeSlot.size),
      );
    }
    return result;
  }

  const prevSlot = slots[fromPos - 1];
  const stride =
    prevSlot && slotFullIndex(prevSlot, fromPos - 1) === fromIndex - 1
      ? activeSlot.start + activeSlot.size - (prevSlot.start + prevSlot.size)
      : activeSlot.size;
  shiftRange(result, slots, toPos, fromPos - 1, stride);
  if (options?.includeActive) {
    result.set(activeSlot.key, targetSlot.start - activeSlot.start);
  }
  return result;
}

/**
 * Returns the pixel offset along the sort axis for an insertion indicator at `insertionIndex`
 * in `[0..totalCount]`, mapping full-list indices cleanly against sparse virtualized slots.
 */
export function computeIndicatorOffset(
  slots: readonly SortableItemSlot[],
  insertionIndex: number,
): number {
  if (slots.length === 0) return 0;
  const first = slots[0];
  if (first && insertionIndex <= slotFullIndex(first, 0)) {
    return first.start;
  }
  const last = slots[slots.length - 1];
  if (last && insertionIndex > slotFullIndex(last, slots.length - 1)) {
    return last.start + last.size;
  }
  let pos = slots.length;
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (slot && slotFullIndex(slot, i) >= insertionIndex) {
      pos = i;
      break;
    }
  }
  if (pos <= 0) return first?.start ?? 0;
  if (pos >= slots.length) return last ? last.start + last.size : 0;
  const prev = slots[pos - 1];
  const next = slots[pos];
  if (!prev || !next) return 0;
  const prevEnd = prev.start + prev.size;
  const prevFull = slotFullIndex(prev, pos - 1);
  const nextFull = slotFullIndex(next, pos);
  if (nextFull > prevFull + 1) {
    return insertionIndex <= prevFull + 1 ? prevEnd : next.start;
  }
  return (prevEnd + next.start) / 2;
}
