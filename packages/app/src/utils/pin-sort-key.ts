import { MAX_WORKSPACE_PIN_SORT_KEY_LENGTH } from "@getpaseo/protocol/workspace-pin-sort-key";

const MIN_DIGIT = 32;
const MAX_DIGIT = 126;
const MIDDLE_DIGIT = "O";

export function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

// A virtual digit at either edge represents a bound that ran out of characters.
// Generated keys never end in the minimum digit, leaving room before a prefix.
export function pinSortKeyBetween(lower: string | null, upper: string | null): string | null {
  if (lower !== null && upper !== null && lower >= upper) return null;

  let suffixBelow = lower ?? "";
  let suffixAbove = upper;
  let prefix = "";
  while (prefix.length < MAX_WORKSPACE_PIN_SORT_KEY_LENGTH) {
    if (suffixAbove === "") return null;
    const lowDigit = suffixBelow.length > 0 ? suffixBelow.charCodeAt(0) : MIN_DIGIT - 1;
    const highDigit = suffixAbove === null ? MAX_DIGIT + 1 : suffixAbove.charCodeAt(0);
    if (highDigit - lowDigit > 1) {
      const digit = Math.floor((lowDigit + highDigit) / 2);
      const key = prefix + String.fromCharCode(digit) + (digit === MIN_DIGIT ? MIDDLE_DIGIT : "");
      return key.length <= MAX_WORKSPACE_PIN_SORT_KEY_LENGTH ? key : null;
    }
    if (lowDigit < MIN_DIGIT) {
      prefix += String.fromCharCode(MIN_DIGIT);
      suffixAbove = suffixAbove!.slice(1);
    } else {
      prefix += suffixBelow[0];
      suffixBelow = suffixBelow.slice(1);
      suffixAbove = lowDigit === highDigit ? suffixAbove!.slice(1) : null;
    }
  }
  return null;
}

interface IndexedPin {
  id: string;
  oldIndex: number;
}

function longestIncreasingPins(pins: IndexedPin[], movedId?: string): string[] {
  // Drag events identify the moved row. Use that to disambiguate adjacent swaps
  // when either row could be outside a longest increasing subsequence.
  if (pins.every(({ oldIndex }, index) => index === 0 || pins[index - 1]!.oldIndex < oldIndex)) {
    return pins.map(({ id }) => id);
  }
  const stationary = pins.filter(({ id }) => id !== movedId);
  if (
    stationary.length !== pins.length &&
    stationary.every(
      ({ oldIndex }, index) => index === 0 || stationary[index - 1]!.oldIndex < oldIndex,
    )
  ) {
    return stationary.map(({ id }) => id);
  }

  // tails[n] is the position of the smallest tail of a subsequence of length n + 1.
  const tails: number[] = [];
  const predecessors: number[] = [];
  for (const [index, { oldIndex }] of pins.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (pins[tails[middle]!]!.oldIndex < oldIndex) low = middle + 1;
      else high = middle;
    }
    predecessors[index] = tails[low - 1] ?? -1;
    tails[low] = index;
  }
  const result: string[] = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = predecessors[index]!) {
    result.push(pins[index]!.id);
  }
  return result;
}

function assignBetween(
  ids: readonly string[],
  lower: string | null,
  upper: string,
  keys: Map<string, string>,
): boolean {
  if (ids.length === 0) return true;
  // Bisect a run to keep its keys short even when many rows move together.
  const middle = Math.floor(ids.length / 2);
  const key = pinSortKeyBetween(lower, upper);
  if (key === null) return false;
  keys.set(ids[middle]!, key);
  return (
    assignBetween(ids.slice(0, middle), key, upper, keys) &&
    assignBetween(ids.slice(middle + 1), lower, key, keys)
  );
}

export function planPinSortKeys(input: {
  current: readonly { id: string; key: string }[];
  desiredIds: readonly string[];
  hiddenIds: ReadonlySet<string>;
  movedId?: string;
  now: string;
}): Map<string, string> {
  const { current, desiredIds, hiddenIds, movedId, now } = input;
  const changes = new Map<string, string>();
  if (desiredIds.every((id, index) => id === current[index]?.id)) return changes;

  const byId = new Map(current.map(({ id, key }, oldIndex) => [id, { key, oldIndex }]));
  const anchors = new Set(hiddenIds);
  let start = 0;
  let oldStart = -1;
  for (let end = 0; end <= desiredIds.length; end++) {
    const id = desiredIds[end];
    if (id !== undefined && !hiddenIds.has(id)) continue;
    const oldEnd = id === undefined ? current.length : byId.get(id)!.oldIndex;
    const candidates = desiredIds.slice(start, end).flatMap((visibleId) => {
      const { oldIndex } = byId.get(visibleId)!;
      return oldIndex > oldStart && oldIndex < oldEnd ? [{ id: visibleId, oldIndex }] : [];
    });
    for (const keptId of longestIncreasingPins(candidates, movedId)) anchors.add(keptId);
    start = end + 1;
    oldStart = oldEnd;
  }

  const oldTop = current[0]!.key;
  const topKey = now > oldTop ? now : oldTop + MIDDLE_DIGIT;
  const rebalance = () => {
    // Equal adjacent keys or an exhausted ASCII interval need more space.
    // Re-key the visible hosts' pins in their planned order, including hidden rows.
    changes.clear();
    if (!assignBetween(desiredIds, null, now, changes)) {
      throw new Error("Could not assign pinned workspace sort keys");
    }
    return changes;
  };

  let lastAnchor = -1;
  for (let index = 0; index <= desiredIds.length; index++) {
    const id = desiredIds[index];
    if (id !== undefined && !anchors.has(id)) continue;
    if (index > lastAnchor + 1) {
      const lower = id === undefined ? null : byId.get(id)!.key;
      const upperId = desiredIds[lastAnchor];
      let upper: string;
      let from = lastAnchor + 1;
      if (upperId === undefined) {
        if (topKey.length > MAX_WORKSPACE_PIN_SORT_KEY_LENGTH) return rebalance();
        changes.set(desiredIds[from++]!, topKey);
        upper = topKey;
      } else {
        upper = byId.get(upperId)!.key;
      }
      if (!assignBetween(desiredIds.slice(from, index), lower, upper, changes)) return rebalance();
    }
    lastAnchor = index;
  }
  return changes;
}
