import { createContext } from "react";
import type { ScrollAxis } from "../types";

export interface KeyboardReorderState {
  activeKey: string;
  fromIndex: number;
  targetIndex: number;
}

export interface SortableKeyInput {
  key: string;
  focusedKey: string;
  focusedIndex: number;
  count: number;
  axis: ScrollAxis;
}

export type KeyboardReorderResult =
  | { consumed: false }
  | {
      consumed: true;
      next: KeyboardReorderState | null;
      announcement: string;
      commit?: { movedKey: string; fromIndex: number; toIndex: number };
      cancelled?: boolean;
    };

export interface SortableKeyboardBinding {
  active: boolean;
  disabled: boolean;
  /** When true, web handle/row restores DOM focus after a keyboard reorder remounts its transform host. */
  shouldRestoreFocus: boolean;
  onFocusRestored: () => void;
  onKeyDown: (key: string) => boolean;
  onBlur: () => void;
}

export const SortableKeyboardHandleContext = createContext<SortableKeyboardBinding | null>(null);

const isLiftOrDropKey = (key: string) => key === " " || key === "Spacebar" || key === "Enter";

export function handleSortableKey(
  state: KeyboardReorderState | null,
  input: SortableKeyInput,
): KeyboardReorderResult {
  const { key, focusedKey, focusedIndex, count, axis } = input;
  const backwardKey = axis === "vertical" ? "ArrowUp" : "ArrowLeft";
  const forwardKey = axis === "vertical" ? "ArrowDown" : "ArrowRight";
  const arrowHint = axis === "vertical" ? "Up or Down arrow" : "Left or Right arrow";

  if (state === null) {
    if (!isLiftOrDropKey(key) || count <= 1 || focusedIndex < 0 || focusedIndex >= count) {
      return { consumed: false };
    }
    return {
      consumed: true,
      next: { activeKey: focusedKey, fromIndex: focusedIndex, targetIndex: focusedIndex },
      announcement: `Picked up item at position ${focusedIndex + 1} of ${count}. Use ${arrowHint} to move, Space or Enter to drop, Escape to cancel.`,
    };
  }

  if (focusedKey !== state.activeKey) return { consumed: false };

  if (key === backwardKey) {
    const targetIndex = Math.max(0, state.targetIndex - 1);
    return {
      consumed: true,
      next: { ...state, targetIndex },
      announcement: `Moved to position ${targetIndex + 1} of ${count}.`,
    };
  }

  if (key === forwardKey) {
    const targetIndex = Math.min(count - 1, state.targetIndex + 1);
    return {
      consumed: true,
      next: { ...state, targetIndex },
      announcement: `Moved to position ${targetIndex + 1} of ${count}.`,
    };
  }

  if (isLiftOrDropKey(key)) {
    if (state.targetIndex !== state.fromIndex) {
      return {
        consumed: true,
        next: null,
        commit: {
          movedKey: state.activeKey,
          fromIndex: state.fromIndex,
          toIndex: state.targetIndex,
        },
        announcement: `Dropped at position ${state.targetIndex + 1} of ${count}.`,
      };
    }
    return {
      consumed: true,
      next: null,
      announcement: `Dropped at original position ${state.fromIndex + 1} of ${count}.`,
    };
  }

  if (key === "Escape") {
    return {
      consumed: true,
      next: null,
      cancelled: true,
      announcement: `Reorder cancelled. Returned to position ${state.fromIndex + 1} of ${count}.`,
    };
  }

  return { consumed: false };
}
