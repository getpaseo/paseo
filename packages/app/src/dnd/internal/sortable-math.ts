export interface SortableItemRect {
  offset: number;
  size: number;
}

export function moveArrayItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const next = [...items];
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= next.length ||
    toIndex >= next.length ||
    fromIndex === toIndex
  ) {
    return next;
  }
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/** Computes the visual insertion boundary in `0..rects.length` from pointer coordinate vs item midpoints. */
export function computeInsertionSlot(
  pointerCoord: number,
  rects: readonly SortableItemRect[],
): number {
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i];
    if (pointerCoord < rect.offset + rect.size / 2) return i;
  }
  return rects.length;
}

/** Converts an insertion boundary `0..count` into a target item index `0..count-1`. */
export function insertionSlotToTargetIndex(slot: number, fromIndex: number, count: number): number {
  if (count <= 0) return -1;
  const clamped = Math.max(0, Math.min(count, slot));
  if (fromIndex < 0 || fromIndex >= count) return Math.min(clamped, count - 1);
  if (clamped === fromIndex || clamped === fromIndex + 1) return fromIndex;
  return clamped > fromIndex ? Math.min(clamped - 1, count - 1) : clamped;
}

/** Single target calculation shared by move, indicator, drop, and tests. */
export function resolveSortableTarget(
  pointerCoord: number,
  rects: readonly SortableItemRect[],
  fromIndex: number,
): { slot: number; targetIndex: number } {
  const slot = computeInsertionSlot(pointerCoord, rects);
  return {
    slot,
    targetIndex: insertionSlotToTargetIndex(slot, fromIndex, rects.length),
  };
}

/** Computes the pixel position along the list axis for an insertion indicator at `slot` (`0..rects.length`). */
export function computeInsertionIndicatorOffset(
  slot: number,
  rects: readonly SortableItemRect[],
): number {
  if (rects.length === 0) return 0;
  const clamped = Math.max(0, Math.min(rects.length, slot));
  if (clamped === 0) return rects[0].offset;
  if (clamped === rects.length) {
    const last = rects[rects.length - 1];
    return last.offset + last.size;
  }
  const prevEnd = rects[clamped - 1].offset + rects[clamped - 1].size;
  return (prevEnd + rects[clamped].offset) / 2;
}

/**
 * Computes exact sibling displacement deltas (in px along axis) for every non-dragged item when
 * `fromIndex` moves to `targetIndex`, preserving variable item sizes and inter-item gaps.
 */
export function computeSiblingDisplacements(
  rects: readonly SortableItemRect[],
  fromIndex: number,
  targetIndex: number,
): number[] {
  const result = Array.from({ length: rects.length }, () => 0);
  if (
    rects.length <= 1 ||
    fromIndex < 0 ||
    fromIndex >= rects.length ||
    targetIndex < 0 ||
    targetIndex >= rects.length ||
    fromIndex === targetIndex
  ) {
    return result;
  }
  if (fromIndex < targetIndex) {
    const shift = rects[fromIndex].offset - rects[fromIndex + 1].offset;
    for (let i = fromIndex + 1; i <= targetIndex; i += 1) result[i] = shift;
  } else {
    const prevEnd = rects[fromIndex - 1].offset + rects[fromIndex - 1].size;
    const fromEnd = rects[fromIndex].offset + rects[fromIndex].size;
    const shift = fromEnd - prevEnd;
    for (let i = targetIndex; i < fromIndex; i += 1) result[i] = shift;
  }
  return result;
}

/** Computes the translation delta (in px) to place the lifted item into `targetIndex` (keyboard drag). */
export function computeDraggedSlotOffset(
  rects: readonly SortableItemRect[],
  fromIndex: number,
  targetIndex: number,
): number {
  if (
    fromIndex < 0 ||
    fromIndex >= rects.length ||
    targetIndex < 0 ||
    targetIndex >= rects.length ||
    fromIndex === targetIndex
  ) {
    return 0;
  }
  if (fromIndex < targetIndex) {
    const targetEnd = rects[targetIndex].offset + rects[targetIndex].size;
    return targetEnd - rects[fromIndex].size - rects[fromIndex].offset;
  }
  return rects[targetIndex].offset - rects[fromIndex].offset;
}
