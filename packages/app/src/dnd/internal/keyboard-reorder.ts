import type { ScrollAxis } from "../types";
import type { DragHandleKeyEvent } from "./driver/controllers";
import { sameKeyOrder } from "./reorder-order-hold";

export interface KeyboardReorderState {
  activeKey: string | null;
  originIndex: number;
  currentIndex: number;
  liftKeys: readonly string[];
  announcement: string;
}

export interface KeyboardReorderConfig {
  keys: readonly string[];
  axis: ScrollAxis;
  disabled: boolean;
  onMovePreview?: (activeKey: string | null, fromIndex: number, toIndex: number) => void;
  onCommit: (
    movedKey: string,
    fromIndex: number,
    toIndex: number,
    liftKeys: readonly string[],
  ) => void;
}

function isLiftDropKey(key: string): boolean {
  return key === " " || key === "Spacebar" || key === "Enter";
}

function arrowDeltaForAxis(key: string, axis: ScrollAxis): -1 | 0 | 1 {
  if (axis === "vertical") {
    if (key === "ArrowUp") return -1;
    if (key === "ArrowDown") return 1;
    return 0;
  }
  if (key === "ArrowLeft") return -1;
  if (key === "ArrowRight") return 1;
  return 0;
}

export function createKeyboardReorderController(initial: KeyboardReorderConfig) {
  let keys: readonly string[] = initial.keys;
  let axis: ScrollAxis = initial.axis;
  let disabled: boolean = initial.disabled;
  let state: KeyboardReorderState = {
    activeKey: null,
    originIndex: -1,
    currentIndex: -1,
    liftKeys: [],
    announcement: "",
  };
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (next: KeyboardReorderState) => {
    state = next;
    emit();
  };

  const cancel = (announce: boolean) => {
    if (state.activeKey === null) return;
    const originPos = state.originIndex + 1;
    const total = state.liftKeys.length || keys.length;
    setState({
      activeKey: null,
      originIndex: -1,
      currentIndex: -1,
      liftKeys: [],
      announcement: announce
        ? `Reordering cancelled. Item returned to position ${originPos} of ${total}.`
        : state.announcement,
    });
    initial.onMovePreview?.(null, -1, -1);
  };

  return {
    getState: (): KeyboardReorderState => state,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    syncList: (next: { keys: readonly string[]; axis: ScrollAxis; disabled: boolean }) => {
      keys = next.keys;
      axis = next.axis;
      disabled = next.disabled;
      if (state.activeKey === null) return;
      // Cancel cleanly whenever the list is disabled or the key sequence changes mid-lift,
      // preventing stale neighbor moves or misleading drop announcements.
      if (disabled || !sameKeyOrder(next.keys, state.liftKeys)) {
        cancel(true);
      }
    },
    handleKeyDown: (itemKey: string, event: DragHandleKeyEvent): boolean => {
      if (disabled) {
        if (state.activeKey !== null) cancel(true);
        return false;
      }

      if (isLiftDropKey(event.key)) {
        if (state.activeKey === null) {
          const index = keys.indexOf(itemKey);
          if (index < 0 || keys.length <= 1) return false;
          event.preventDefault();
          const liftKeys = keys.slice();
          setState({
            activeKey: itemKey,
            originIndex: index,
            currentIndex: index,
            liftKeys,
            announcement: `Picked up item at position ${index + 1} of ${liftKeys.length}. Use arrow keys to move, Space or Enter to drop, Escape to cancel.`,
          });
          initial.onMovePreview?.(itemKey, index, index);
          return true;
        }
        if (state.activeKey !== itemKey) return false;
        event.preventDefault();
        const { activeKey, originIndex, currentIndex, liftKeys } = state;
        const total = liftKeys.length;
        const droppedAnnouncement =
          currentIndex === originIndex
            ? `Dropped item at its original position ${originIndex + 1} of ${total}.`
            : `Dropped item at position ${currentIndex + 1} of ${total}.`;
        setState({
          activeKey: null,
          originIndex: -1,
          currentIndex: -1,
          liftKeys: [],
          announcement: droppedAnnouncement,
        });
        if (currentIndex !== originIndex) {
          initial.onCommit(activeKey, originIndex, currentIndex, liftKeys);
        } else {
          initial.onMovePreview?.(null, -1, -1);
        }
        return true;
      }

      if (state.activeKey !== itemKey) return false;

      if (event.key === "Escape") {
        event.preventDefault();
        cancel(true);
        return true;
      }

      const delta = arrowDeltaForAxis(event.key, axis);
      if (delta === 0) return false;

      event.preventDefault();
      const nextIndex = Math.max(
        0,
        Math.min(state.liftKeys.length - 1, state.currentIndex + delta),
      );
      if (nextIndex !== state.currentIndex) {
        setState({
          activeKey: state.activeKey,
          originIndex: state.originIndex,
          currentIndex: nextIndex,
          liftKeys: state.liftKeys,
          announcement: `Moved to position ${nextIndex + 1} of ${state.liftKeys.length}.`,
        });
        initial.onMovePreview?.(state.activeKey, state.originIndex, nextIndex);
      }
      return true;
    },
    handleBlur: (itemKey: string) => {
      if (state.activeKey === itemKey) {
        cancel(true);
      }
    },
    cancel: () => cancel(true),
  };
}

export type KeyboardReorderController = ReturnType<typeof createKeyboardReorderController>;
