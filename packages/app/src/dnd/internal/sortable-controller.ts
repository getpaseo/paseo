import type { DragPayload, DropContext, ScrollAxis, SortableFeedback, WindowRect } from "../types";
import type { DragHandleKeyEvent } from "./driver/controllers";
import { createKeyboardReorderController } from "./keyboard-reorder";
import type { DragSession } from "./session";
import {
  computeIndicatorOffset,
  computeInsertionIndex,
  computeSiblingDisplacements,
  computeTargetIndex,
  insertionIndexToTargetIndex,
  moveToIndicatorIndex,
  sortableSourceId,
  type SortableItemSlot,
} from "./sortable-math";

export interface DisplacementCell {
  value: number;
}

export type DisplacementWriter = (cell: DisplacementCell, value: number, animate: boolean) => void;

export interface RowLayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PreviewAnchor {
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
}

export interface IndicatorState {
  index: number;
  offset: number;
}

export interface SortableControllerConfig {
  listId: string;
  session: DragSession;
  axis: ScrollAxis;
  feedback: SortableFeedback;
  keys: readonly string[];
  disabled: boolean;
  writeDisplacement: DisplacementWriter;
  onCommitReorder: (
    movedKey: string,
    fromIndex: number,
    toIndex: number,
    dragStartKeys: readonly string[],
  ) => void;
}

interface ActivePointerDrag {
  dragSeq: number;
  ownedDragId: number | null;
  key: string;
  fromIndex: number;
  targetIndex: number;
  dragStartKeys: readonly string[];
  startPointer: { x: number; y: number } | null;
  snapshotListRect: WindowRect | null;
  liveListRect: WindowRect | null;
  hasLiveTargetRect: boolean;
  hasScrolledSinceBegin: boolean;
  anchorSource: "none" | "layout" | "measured";
  rawRowRects: Map<string, WindowRect>;
  slots: SortableItemSlot[];
}

const isValidRect = (r: WindowRect | null | undefined): r is WindowRect =>
  Boolean(r && r.width > 0 && r.height > 0 && Number.isFinite(r.x + r.y + r.width + r.height));

export function createSortableController(initial: SortableControllerConfig) {
  let axis: ScrollAxis = initial.axis;
  let feedback: SortableFeedback = initial.feedback;
  let keys: readonly string[] = initial.keys;
  let disabled: boolean = initial.disabled;
  let onCommitReorder = initial.onCommitReorder;
  let dragSeqCounter = 0;

  let activeDrag: ActivePointerDrag | null = null;
  let previewAnchor: PreviewAnchor | null = null;
  let indicatorState: IndicatorState | null = null;

  const rowLayouts = new Map<string, RowLayoutBox>();
  const rowOffsets = new Map<string, DisplacementCell>();

  const previewListeners = new Set<() => void>();
  const indicatorListeners = new Set<() => void>();

  const emit = (set: Set<() => void>) => {
    for (const fn of set) fn();
  };

  const subscribe = (set: Set<() => void>, fn: () => void): (() => void) => {
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  };

  const setPreviewAnchor = (next: PreviewAnchor | null) => {
    if (
      previewAnchor === next ||
      (previewAnchor &&
        next &&
        previewAnchor.width === next.width &&
        previewAnchor.height === next.height &&
        previewAnchor.offsetX === next.offsetX &&
        previewAnchor.offsetY === next.offsetY)
    ) {
      return;
    }
    previewAnchor = next;
    emit(previewListeners);
  };

  const setIndicatorState = (next: IndicatorState | null) => {
    if (
      indicatorState === next ||
      (indicatorState &&
        next &&
        indicatorState.index === next.index &&
        indicatorState.offset === next.offset)
    ) {
      return;
    }
    indicatorState = next;
    emit(indicatorListeners);
  };

  const buildSlotsFromLayouts = (orderedKeys: readonly string[]): SortableItemSlot[] => {
    const slots: SortableItemSlot[] = [];
    for (const key of orderedKeys) {
      const box = rowLayouts.get(key);
      if (!box) continue;
      slots.push({
        key,
        start: axis === "vertical" ? box.y : box.x,
        size: axis === "vertical" ? box.height : box.width,
      });
    }
    return slots;
  };

  const resetDisplacements = () => {
    for (const cell of rowOffsets.values()) {
      initial.writeDisplacement(cell, 0, false);
    }
  };

  const applyDisplacements = (
    slots: readonly SortableItemSlot[],
    fromIndex: number,
    toIndex: number,
    options?: { includeActive?: boolean },
  ) => {
    if (feedback !== "displace") {
      resetDisplacements();
      return;
    }
    const shifts = computeSiblingDisplacements(slots, fromIndex, toIndex, options);
    for (const [key, cell] of rowOffsets) {
      const shift = shifts.get(key) ?? 0;
      initial.writeDisplacement(cell, shift, true);
    }
  };

  const refreshSlotsFromRawRects = (drag: ActivePointerDrag) => {
    if (drag.hasScrolledSinceBegin || !drag.snapshotListRect || drag.rawRowRects.size === 0) {
      return;
    }
    for (const [key, rect] of drag.rawRowRects) {
      rowLayouts.set(key, {
        x: rect.x - drag.snapshotListRect.x,
        y: rect.y - drag.snapshotListRect.y,
        width: rect.width,
        height: rect.height,
      });
    }
    drag.slots = buildSlotsFromLayouts(drag.dragStartKeys);
  };

  const tryResolvePreviewAnchor = (drag: ActivePointerDrag) => {
    if (!drag.startPointer) return;
    const rawActive = drag.rawRowRects.get(drag.key);
    if (rawActive && !drag.hasScrolledSinceBegin && drag.anchorSource !== "measured") {
      drag.anchorSource = "measured";
      setPreviewAnchor({
        width: rawActive.width,
        height: rawActive.height,
        offsetX: rawActive.x - drag.startPointer.x,
        offsetY: rawActive.y - drag.startPointer.y,
      });
      return;
    }
    if (drag.anchorSource !== "none") return;
    const listRect = drag.snapshotListRect ?? drag.liveListRect;
    const layout = rowLayouts.get(drag.key);
    if (!listRect || !layout) return;
    drag.anchorSource = "layout";
    setPreviewAnchor({
      width: layout.width,
      height: layout.height,
      offsetX: listRect.x + layout.x - drag.startPointer.x,
      offsetY: listRect.y + layout.y - drag.startPointer.y,
    });
  };

  const clearPointerDrag = () => {
    activeDrag = null;
    resetDisplacements();
    setIndicatorState(null);
    setPreviewAnchor(null);
  };

  const keyboard = createKeyboardReorderController({
    keys,
    axis,
    disabled,
    onMovePreview: (activeKey, fromIndex, toIndex) => {
      if (activeKey === null) {
        resetDisplacements();
        setIndicatorState(null);
        return;
      }
      const slots = buildSlotsFromLayouts(keys);
      if (feedback === "displace") {
        applyDisplacements(slots, fromIndex, toIndex, { includeActive: true });
        setIndicatorState(null);
      } else {
        const indicatorIndex = moveToIndicatorIndex(fromIndex, toIndex);
        setIndicatorState(
          indicatorIndex === null
            ? null
            : { index: indicatorIndex, offset: computeIndicatorOffset(slots, indicatorIndex) },
        );
      }
    },
    onCommit: (movedKey, fromIndex, toIndex) => {
      resetDisplacements();
      setIndicatorState(null);
      onCommitReorder(movedKey, fromIndex, toIndex, keys);
    },
  });

  const cancelActiveDrag = () => {
    const ownedDragId = activeDrag?.ownedDragId ?? null;
    clearPointerDrag();
    keyboard.cancel();
    if (ownedDragId !== null) {
      initial.session.cancel(ownedDragId);
    }
  };

  const updatePointerTarget = (
    drag: ActivePointerDrag,
    pointer: { x: number; y: number },
    listRect: WindowRect,
  ) => {
    if (drag.slots.length === 0) {
      drag.slots = buildSlotsFromLayouts(drag.dragStartKeys);
    }
    if (drag.slots.length === 0) return;
    const localPointer = axis === "vertical" ? pointer.y - listRect.y : pointer.x - listRect.x;
    if (feedback === "indicator") {
      const insertionIndex = computeInsertionIndex(localPointer, drag.slots);
      const nextTarget = insertionIndexToTargetIndex(
        insertionIndex,
        drag.fromIndex,
        drag.slots.length,
      );
      drag.targetIndex = nextTarget;
      const indicatorIndex = nextTarget === drag.fromIndex ? null : insertionIndex;
      setIndicatorState(
        indicatorIndex === null
          ? null
          : {
              index: indicatorIndex,
              offset: computeIndicatorOffset(drag.slots, indicatorIndex),
            },
      );
      return;
    }
    const nextTarget = computeTargetIndex(localPointer, drag.slots, drag.fromIndex);
    if (nextTarget !== drag.targetIndex) {
      drag.targetIndex = nextTarget;
      applyDisplacements(drag.slots, drag.fromIndex, nextTarget);
    }
  };

  return {
    syncProps: (next: {
      axis: ScrollAxis;
      feedback: SortableFeedback;
      keys: readonly string[];
      disabled: boolean;
      onCommitReorder?: SortableControllerConfig["onCommitReorder"];
    }) => {
      axis = next.axis;
      feedback = next.feedback;
      keys = next.keys;
      disabled = next.disabled;
      if (next.onCommitReorder) onCommitReorder = next.onCommitReorder;
      keyboard.syncList({ keys, axis, disabled });
      if (disabled && activeDrag) {
        cancelActiveDrag();
      }
    },

    reportRowLayout: (key: string, box: RowLayoutBox) => {
      rowLayouts.set(key, box);
      if (activeDrag) {
        if (activeDrag.slots.length < activeDrag.dragStartKeys.length) {
          activeDrag.slots = buildSlotsFromLayouts(activeDrag.dragStartKeys);
        }
        tryResolvePreviewAnchor(activeDrag);
      }
    },

    removeRowLayout: (key: string) => {
      rowLayouts.delete(key);
    },

    registerRowOffset: (key: string, cell: DisplacementCell) => {
      rowOffsets.set(key, cell);
    },

    unregisterRowOffset: (key: string, cell: DisplacementCell) => {
      if (rowOffsets.get(key) === cell) {
        rowOffsets.delete(key);
      }
    },

    beginDrag: (itemKey: string, fromIndex: number): number => {
      keyboard.cancel();
      resetDisplacements();
      setIndicatorState(null);
      setPreviewAnchor(null);

      const dragSeq = ++dragSeqCounter;
      const expectedSourceId = sortableSourceId(initial.listId, itemKey);
      const activeSessionDrag = initial.session.getActiveDrag();
      const ownsSession = activeSessionDrag?.sourceId === expectedSourceId;

      activeDrag = {
        dragSeq,
        ownedDragId: ownsSession ? activeSessionDrag.dragId : null,
        key: itemKey,
        fromIndex,
        targetIndex: fromIndex,
        dragStartKeys: keys.slice(),
        startPointer: ownsSession ? { ...activeSessionDrag.startPointer } : null,
        snapshotListRect: null,
        liveListRect: null,
        hasLiveTargetRect: false,
        hasScrolledSinceBegin: false,
        anchorSource: "none",
        rawRowRects: new Map(),
        slots: buildSlotsFromLayouts(keys),
      };
      return dragSeq;
    },

    applyMeasuredListRect: (dragSeq: number, rect: WindowRect | null) => {
      if (!activeDrag || activeDrag.dragSeq !== dragSeq || !isValidRect(rect)) return;
      const copy = { ...rect };
      if (!activeDrag.snapshotListRect) {
        activeDrag.snapshotListRect = copy;
        refreshSlotsFromRawRects(activeDrag);
      }
      // Never overwrite a live (potentially scroll-shifted) targetRect from DragSession.
      if (!activeDrag.hasLiveTargetRect) {
        activeDrag.liveListRect = copy;
      }
      tryResolvePreviewAnchor(activeDrag);
    },

    applyMeasuredRowRect: (dragSeq: number, itemKey: string, rect: WindowRect | null) => {
      if (!activeDrag || activeDrag.dragSeq !== dragSeq || !isValidRect(rect)) return;
      if (activeDrag.hasScrolledSinceBegin) return;
      activeDrag.rawRowRects.set(itemKey, { ...rect });
      refreshSlotsFromRawRects(activeDrag);
      tryResolvePreviewAnchor(activeDrag);
    },

    updateFromDropContext: (ctx: DropContext<Extract<DragPayload, { kind: "sortable-item" }>>) => {
      if (!activeDrag || ctx.payload.groupId !== initial.listId) return;
      if (!isValidRect(ctx.targetRect)) return;
      const nextRect = { ...ctx.targetRect };
      if (
        activeDrag.liveListRect &&
        (activeDrag.liveListRect.x !== nextRect.x || activeDrag.liveListRect.y !== nextRect.y)
      ) {
        activeDrag.hasScrolledSinceBegin = true;
      }
      activeDrag.hasLiveTargetRect = true;
      activeDrag.liveListRect = nextRect;
      tryResolvePreviewAnchor(activeDrag);
      updatePointerTarget(activeDrag, ctx.pointer, nextRect);
    },

    handleLeave: () => {
      if (!activeDrag) return;
      activeDrag.targetIndex = activeDrag.fromIndex;
      resetDisplacements();
      setIndicatorState(null);
    },

    handleDrop: (ctx: DropContext<Extract<DragPayload, { kind: "sortable-item" }>>) => {
      if (!activeDrag || ctx.payload.groupId !== initial.listId) return;
      const drag = activeDrag;
      const rect = isValidRect(ctx.targetRect) ? ctx.targetRect : drag.liveListRect;
      let finalTarget = drag.targetIndex;
      if (rect) {
        if (drag.slots.length === 0) {
          drag.slots = buildSlotsFromLayouts(drag.dragStartKeys);
        }
        if (drag.slots.length > 0) {
          const localPointer =
            axis === "vertical" ? ctx.pointer.y - rect.y : ctx.pointer.x - rect.x;
          finalTarget =
            feedback === "indicator"
              ? insertionIndexToTargetIndex(
                  computeInsertionIndex(localPointer, drag.slots),
                  drag.fromIndex,
                  drag.slots.length,
                )
              : computeTargetIndex(localPointer, drag.slots, drag.fromIndex);
        }
      }
      const { key, fromIndex, dragStartKeys } = drag;
      clearPointerDrag();
      if (finalTarget !== fromIndex) {
        onCommitReorder(key, fromIndex, finalTarget, dragStartKeys);
      }
    },

    handleDragEnd: (_dropped: boolean) => {
      // If `onDrop` already committed and cleared `activeDrag`, this is a clean no-op.
      if (!activeDrag) return;
      clearPointerDrag();
    },

    cancelActiveDrag,

    getLiveListRect: (): WindowRect | null => activeDrag?.liveListRect ?? null,
    getPreviewAnchor: (): PreviewAnchor | null => previewAnchor,
    subscribePreviewAnchor: (fn: () => void) => subscribe(previewListeners, fn),

    getIndicatorState: (): IndicatorState | null => indicatorState,
    subscribeIndicator: (fn: () => void) => subscribe(indicatorListeners, fn),

    isKeyboardLifted: (itemKey: string): boolean => keyboard.getState().activeKey === itemKey,
    getAnnouncement: (): string => keyboard.getState().announcement,
    subscribeKeyboard: keyboard.subscribe,
    handleKeyDown: (itemKey: string, event: DragHandleKeyEvent): boolean =>
      keyboard.handleKeyDown(itemKey, event),
    handleBlur: (itemKey: string) => keyboard.handleBlur(itemKey),

    dispose: () => {
      cancelActiveDrag();
      rowLayouts.clear();
      rowOffsets.clear();
    },
  };
}

export type SortableController = ReturnType<typeof createSortableController>;
