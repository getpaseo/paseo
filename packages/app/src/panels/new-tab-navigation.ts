import type { KeyboardInputEvent } from "@/keyboard";
import {
  findFirstEnabledItem,
  focusElementNode,
  hasPointerMoved,
  resolveVerticalNavigationTarget,
  type NavigableItem,
  type PointerPoint,
  type VerticalNavigationKey,
} from "@/components/ui/list-navigation";

export interface NewTabNavigableRow extends NavigableItem {
  activate: () => void;
}

export interface NewTabNavigationSnapshot {
  activeRowId: string | null;
  selectionOwned: boolean;
  suppressHover: boolean;
}

export interface NewTabNavigationControllerOptions {
  hasFocusedTextInput: () => boolean;
  hasActiveOverlay?: () => boolean;
  onFocusPane: () => void;
  onScrollRowIntoView?: (rowId: string) => void;
  scheduleFrame?: (callback: () => void) => () => void;
  scheduleMicrotask?: (callback: () => void) => void;
}

export interface NewTabNavigationController {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => NewTabNavigationSnapshot;
  setRows: (rows: readonly NewTabNavigableRow[]) => void;
  setEnvironment: (input: { isInteractive: boolean; hasHardwareKeyboard: boolean }) => void;
  registerNode: (rowId: string, node: unknown) => void;
  onRowFocus: (rowId: string) => void;
  onRowBlur: (rowId: string) => void;
  onRowPointerMove: (rowId: string, disabled: boolean, point: PointerPoint | null) => void;
  onControlPointerDown: () => void;
  onContainerPointerDown: () => void;
  handleKeyDown: (event: KeyboardInputEvent) => boolean;
  dispose: () => void;
}

function defaultScheduleFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  callback();
  return () => {};
}

function defaultScheduleMicrotask(callback: () => void): void {
  queueMicrotask(callback);
}

/**
 * Owns NewTabPanel's keyboard selection lifecycle: initial item-0 auto-selection, focus/blur
 * ownership handoff, row fallback when items change, background-click refocus, and hover
 * coordination. Views subscribe to snapshots and forward UI events without mirroring state.
 */
export function createNewTabNavigationController(
  options: NewTabNavigationControllerOptions,
): NewTabNavigationController {
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
  const scheduleMicrotask = options.scheduleMicrotask ?? defaultScheduleMicrotask;
  const nodes = new Map<string, unknown>();
  const listeners = new Set<() => void>();

  let rows: readonly NewTabNavigableRow[] = [];
  let isInteractive = false;
  let hasHardwareKeyboard = false;
  let didInitialAutoFocus = false;
  let activeRowId: string | null = null;
  let focusedRowId: string | null = null;
  let selectionOwned = false;
  let suppressHover = false;
  let pendingFocusRowId: string | null = null;
  let pointerDownInsideControl = false;
  let lastPointerPoint: PointerPoint | null = null;
  let cancelBgFocusFrame: (() => void) | null = null;
  let snapshot: NewTabNavigationSnapshot = {
    activeRowId,
    selectionOwned,
    suppressHover,
  };

  function emitIfChanged(): void {
    if (
      snapshot.activeRowId === activeRowId &&
      snapshot.selectionOwned === selectionOwned &&
      snapshot.suppressHover === suppressHover
    ) {
      return;
    }
    snapshot = { activeRowId, selectionOwned, suppressHover };
    for (const listener of listeners) {
      listener();
    }
  }

  function focusRow(rowId: string, opts?: { scroll?: boolean }): void {
    activeRowId = rowId;
    selectionOwned = true;
    pendingFocusRowId = rowId;
    emitIfChanged();
    focusElementNode(nodes.get(rowId), { preventScroll: !opts?.scroll });
    if (opts?.scroll) {
      options.onScrollRowIntoView?.(rowId);
    }
    scheduleMicrotask(() => {
      if (pendingFocusRowId === rowId) {
        pendingFocusRowId = null;
      }
    });
  }

  function focusFirstEnabledRow(): void {
    const first = findFirstEnabledItem(rows);
    if (first) {
      focusRow(first.id, { scroll: false });
    }
  }

  function syncSelectionForCurrentState(): void {
    if (!isInteractive) {
      didInitialAutoFocus = false;
      selectionOwned = false;
      emitIfChanged();
      return;
    }

    if (hasHardwareKeyboard && !didInitialAutoFocus) {
      if (options.hasActiveOverlay?.()) return;
      const first = findFirstEnabledItem(rows);
      if (first) {
        didInitialAutoFocus = true;
        focusRow(first.id, { scroll: false });
        return;
      }
    }

    if (!selectionOwned) return;
    const stillEnabled =
      activeRowId !== null && rows.some((row) => row.id === activeRowId && !row.disabled);
    if (stillEnabled) return;

    const fallback = findFirstEnabledItem(rows);
    if (fallback) {
      focusRow(fallback.id, { scroll: false });
      return;
    }
    activeRowId = null;
    selectionOwned = false;
    emitIfChanged();
  }

  function navigateVertical(event: KeyboardInputEvent, key: VerticalNavigationKey): boolean {
    const nextRow = resolveVerticalNavigationTarget(rows, activeRowId, key);
    if (!nextRow) return false;
    suppressHover = true;
    focusRow(nextRow.id, { scroll: true });
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return snapshot;
    },

    setRows(nextRows) {
      rows = nextRows;
      syncSelectionForCurrentState();
    },

    setEnvironment(input) {
      isInteractive = input.isInteractive;
      hasHardwareKeyboard = input.hasHardwareKeyboard;
      syncSelectionForCurrentState();
    },

    registerNode(rowId, node) {
      if (node !== null && node !== undefined) {
        nodes.set(rowId, node);
      } else {
        nodes.delete(rowId);
      }
    },

    onRowFocus(rowId) {
      focusedRowId = rowId;
      activeRowId = rowId;
      selectionOwned = true;
      if (pendingFocusRowId === rowId) {
        pendingFocusRowId = null;
      }
      emitIfChanged();
    },

    onRowBlur(rowId) {
      if (focusedRowId === rowId) {
        focusedRowId = null;
      }
      if (pendingFocusRowId !== null && pendingFocusRowId !== rowId) {
        return;
      }
      // Late blur from a previous row after focus already landed on another row (GPUI focus order).
      if (activeRowId !== rowId || focusedRowId !== null) {
        return;
      }
      selectionOwned = false;
      emitIfChanged();
    },

    onRowPointerMove(rowId, disabled, point) {
      if (disabled) return;
      if (point !== null && !hasPointerMoved(lastPointerPoint, point)) return;
      if (point !== null) {
        lastPointerPoint = point;
      }
      suppressHover = false;
      if (activeRowId === rowId) {
        emitIfChanged();
        return;
      }
      if (selectionOwned || focusedRowId !== null) {
        focusRow(rowId, { scroll: false });
        return;
      }
      activeRowId = rowId;
      emitIfChanged();
    },

    onControlPointerDown() {
      pointerDownInsideControl = true;
    },

    onContainerPointerDown() {
      options.onFocusPane();
      const insideControl = pointerDownInsideControl;
      pointerDownInsideControl = false;
      if (insideControl) return;
      cancelBgFocusFrame?.();
      cancelBgFocusFrame = scheduleFrame(() => {
        cancelBgFocusFrame = null;
        focusFirstEnabledRow();
      });
    },

    handleKeyDown(event) {
      if (!selectionOwned || options.hasFocusedTextInput()) return false;
      if (event.metaKey || event.ctrlKey || event.altKey) return false;

      switch (event.key) {
        case "ArrowDown":
        case "ArrowUp":
        case "Home":
        case "End":
          return navigateVertical(event, event.key);
        case "Enter": {
          if (event.shiftKey || event.repeat) return false;
          const activeRow =
            activeRowId === null
              ? null
              : rows.find((row) => row.id === activeRowId && !row.disabled);
          if (!activeRow) return false;
          event.preventDefault();
          event.stopPropagation();
          activeRow.activate();
          return true;
        }
        default:
          return false;
      }
    },

    dispose() {
      cancelBgFocusFrame?.();
      cancelBgFocusFrame = null;
    },
  };
}
