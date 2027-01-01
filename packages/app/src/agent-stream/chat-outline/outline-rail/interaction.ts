import { createChatOutlineHoverIntent } from "../hover-intent";

export interface OutlineInteractionState {
  /** The tick the pointer rests on or the keyboard is on. */
  attentionTick: number | null;
  /**
   * - `closed`: no list.
   * - `scrubbing`: the list shows the prompts of `attentionTick`.
   * - `frozen`: the reader is in the list, so it stays where they left it.
   */
  list: "closed" | "scrubbing" | "frozen";
}

interface PointerPoint {
  x: number;
  y: number;
}

/**
 * What the reader is doing with the outline: resting on a tick, crossing the rail, scrubbing the
 * list, reading inside it. The rail and the list report pointer and focus events here and draw
 * `getState()`.
 */
export interface OutlineInteraction {
  subscribe(listener: () => void): () => void;
  getState(): OutlineInteractionState;
  /** Whether resting on a tick opens the prompt list, or only points at the tick. */
  setOpensList(opensList: boolean): void;
  enterRail(point: PointerPoint): void;
  moveOverRail(point: PointerPoint): void;
  leaveRail(): void;
  enterTick(tick: number): void;
  focusTick(tick: number): void;
  blurTick(tick: number): void;
  /** The space between the rail and the list belongs to neither, and holds the list open. */
  enterListGap(): void;
  enterList(): void;
  leaveList(): void;
  focusList(): void;
  blurList(): void;
  /** Stops following the rail, because the reader moved the list. */
  freeze(): void;
  /** Opens the list for input that cannot rest on a tick, such as touch. */
  openListAt(tick: number): void;
  finishJump(): void;
  dismiss(): void;
  dispose(): void;
}

const LIST_CLOSE_GRACE_MS = 160;
const CLOSED: OutlineInteractionState = { attentionTick: null, list: "closed" };

export function createOutlineInteraction(): OutlineInteraction {
  const listeners = new Set<() => void>();
  let state = CLOSED;
  let opensList = false;
  let list: OutlineInteractionState["list"] = "closed";
  let hoveredTick: number | null = null;
  let focusedTick: number | null = null;
  let isPointerOnRail = false;
  let isPointerOnList = false;
  let isListFocused = false;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  function publish(): void {
    const attentionTick = list === "frozen" ? null : (hoveredTick ?? focusedTick);
    if (attentionTick === state.attentionTick && list === state.list) return;
    state = { attentionTick, list };
    for (const listener of listeners) listener();
  }

  function cancelClose(): void {
    if (closeTimer === null) return;
    clearTimeout(closeTimer);
    closeTimer = null;
  }

  function closeUnlessOccupied(): void {
    if (list === "closed" || closeTimer !== null) return;
    if (isPointerOnRail || isPointerOnList || isListFocused || focusedTick !== null) return;
    closeTimer = setTimeout(() => {
      closeTimer = null;
      dismiss();
    }, LIST_CLOSE_GRACE_MS);
  }

  function scrubTo(tick: number): void {
    cancelClose();
    hoveredTick = tick;
    list = "scrubbing";
    publish();
  }

  const hoverIntent = createChatOutlineHoverIntent<ReturnType<typeof setTimeout>>({
    activate: (tick) => {
      if (opensList && tick !== null) {
        scrubTo(tick);
        return;
      }
      hoveredTick = tick;
      publish();
    },
    schedule: (callback, delayMs) => setTimeout(callback, delayMs),
    cancel: (timerId) => clearTimeout(timerId),
  });

  function dismiss(): void {
    cancelClose();
    hoverIntent.dispose();
    hoveredTick = null;
    focusedTick = null;
    // The list goes away under the pointer, which then never reports leaving it.
    isPointerOnList = false;
    isListFocused = false;
    list = "closed";
    publish();
  }

  function freeze(): void {
    if (list === "closed") return;
    cancelClose();
    hoveredTick = null;
    list = "frozen";
    publish();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,
    setOpensList(next) {
      if (next === opensList) return;
      opensList = next;
      dismiss();
    },
    enterRail(point) {
      isPointerOnRail = true;
      cancelClose();
      if (list === "closed") hoverIntent.enter(point);
    },
    moveOverRail(point) {
      if (list === "closed") hoverIntent.move(point);
    },
    leaveRail() {
      isPointerOnRail = false;
      if (list === "closed") {
        hoverIntent.leave();
        return;
      }
      hoverIntent.dispose();
      closeUnlessOccupied();
    },
    enterTick(tick) {
      if (list === "closed") {
        hoverIntent.pointAt(tick);
        return;
      }
      scrubTo(tick);
    },
    focusTick(tick) {
      focusedTick = tick;
      if (opensList) {
        cancelClose();
        hoveredTick = null;
        list = "scrubbing";
      }
      publish();
    },
    blurTick(tick) {
      if (focusedTick !== tick) return;
      focusedTick = null;
      publish();
      closeUnlessOccupied();
    },
    enterListGap() {
      isPointerOnList = true;
      cancelClose();
    },
    enterList() {
      isPointerOnList = true;
      freeze();
    },
    leaveList() {
      isPointerOnList = false;
      closeUnlessOccupied();
    },
    focusList() {
      isListFocused = true;
      freeze();
    },
    blurList() {
      isListFocused = false;
      closeUnlessOccupied();
    },
    freeze,
    openListAt(tick) {
      hoverIntent.dispose();
      scrubTo(tick);
    },
    finishJump() {
      if (opensList) {
        dismiss();
        return;
      }
      focusedTick = null;
      publish();
    },
    dismiss,
    dispose() {
      cancelClose();
      hoverIntent.dispose();
    },
  };
}
