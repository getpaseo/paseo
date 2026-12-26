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
  onExternalDrop?: (payload: DragPayload, insertionIndex: number) => void;
}

interface MeasuredListTrack {
  snapshotListRect: WindowRect | null;
  liveListRect: WindowRect | null;
  hasLiveTargetRect: boolean;
  hasScrolledSinceBegin: boolean;
  pendingRowRects: Map<string, WindowRect>;
  slots: SortableItemSlot[];
  slotsDirty: boolean;
}

interface ActivePointerDrag extends MeasuredListTrack {
  dragSeq: number;
  ownedDragId: number | null;
  key: string;
  fromIndex: number;
  targetIndex: number;
  dragStartKeys: readonly string[];
  startPointer: { x: number; y: number } | null;
  anchorSource: "none" | "layout" | "measured";
  activeRawRect: WindowRect | null;
}

interface ExternalHoverDrag extends MeasuredListTrack {
  hoverSeq: number;
  lastPointer: { x: number; y: number } | null;
}

const isValidRect = (r: WindowRect | null | undefined): r is WindowRect =>
  Boolean(r && r.width > 0 && r.height > 0 && Number.isFinite(r.x + r.y + r.width + r.height));

export function createSortableController(initial: SortableControllerConfig) {
  let axis: ScrollAxis = initial.axis;
  let feedback: SortableFeedback = initial.feedback;
  let keys: readonly string[] = initial.keys;
  let disabled: boolean = initial.disabled;
  let onCommitReorder = initial.onCommitReorder;
  let onExternalDrop = initial.onExternalDrop;
  let dragSeqCounter = 0;

  let activeDrag: ActivePointerDrag | null = null;
  let externalHover: ExternalHoverDrag | null = null;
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

  const storeRelativeRowRect = (listRect: WindowRect, key: string, rect: WindowRect) => {
    rowLayouts.set(key, {
      x: rect.x - listRect.x,
      y: rect.y - listRect.y,
      width: rect.width,
      height: rect.height,
    });
  };

  const drainPendingRowRects = (track: MeasuredListTrack) => {
    if (
      track.hasScrolledSinceBegin ||
      !track.snapshotListRect ||
      track.pendingRowRects.size === 0
    ) {
      return;
    }
    for (const [key, rect] of track.pendingRowRects) {
      storeRelativeRowRect(track.snapshotListRect, key, rect);
    }
    track.pendingRowRects.clear();
    track.slotsDirty = true;
  };

  const tryResolvePreviewAnchor = (drag: ActivePointerDrag) => {
    if (!drag.startPointer) return;
    if (drag.activeRawRect && !drag.hasScrolledSinceBegin && drag.anchorSource !== "measured") {
      drag.anchorSource = "measured";
      setPreviewAnchor({
        width: drag.activeRawRect.width,
        height: drag.activeRawRect.height,
        offsetX: drag.activeRawRect.x - drag.startPointer.x,
        offsetY: drag.activeRawRect.y - drag.startPointer.y,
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
    externalHover = null;
    resetDisplacements();
    setIndicatorState(null);
    setPreviewAnchor(null);
  };

  const resolveExternalInsertion = (
    hover: ExternalHoverDrag,
    pointer: { x: number; y: number },
    listRect: WindowRect,
  ): { insertionIndex: number; offset: number } => {
    if (hover.slotsDirty || (hover.slots.length === 0 && keys.length > 0)) {
      hover.slots = buildSlotsFromLayouts(keys);
      hover.slotsDirty = false;
    }
    const localPointer = axis === "vertical" ? pointer.y - listRect.y : pointer.x - listRect.x;
    const insertionIndex = computeInsertionIndex(localPointer, hover.slots);
    return {
      insertionIndex,
      offset: computeIndicatorOffset(hover.slots, insertionIndex),
    };
  };

  const ensureExternalHover = (): ExternalHoverDrag => {
    if (!externalHover) {
      externalHover = {
        hoverSeq: ++dragSeqCounter,
        snapshotListRect: null,
        liveListRect: null,
        hasLiveTargetRect: false,
        hasScrolledSinceBegin: false,
        pendingRowRects: new Map(),
        slots: buildSlotsFromLayouts(keys),
        slotsDirty: false,
        lastPointer: null,
      };
    }
    return externalHover;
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
    onCommit: (movedKey, fromIndex, toIndex, liftKeys) => {
      resetDisplacements();
      setIndicatorState(null);
      onCommitReorder(movedKey, fromIndex, toIndex, liftKeys);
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

  const resolvePointerDestination = (
    drag: ActivePointerDrag,
    pointer: { x: number; y: number },
    listRect: WindowRect,
  ): { targetIndex: number; indicatorIndex: number | null } | null => {
    if (drag.slotsDirty || drag.slots.length === 0) {
      drag.slots = buildSlotsFromLayouts(drag.dragStartKeys);
      drag.slotsDirty = false;
    }
    if (drag.slots.length === 0) return null;
    const localPointer = axis === "vertical" ? pointer.y - listRect.y : pointer.x - listRect.x;
    if (feedback === "indicator") {
      const insertionIndex = computeInsertionIndex(localPointer, drag.slots);
      const targetIndex = insertionIndexToTargetIndex(
        insertionIndex,
        drag.fromIndex,
        drag.slots.length,
      );
      return {
        targetIndex,
        indicatorIndex: targetIndex === drag.fromIndex ? null : insertionIndex,
      };
    }
    return {
      targetIndex: computeTargetIndex(localPointer, drag.slots, drag.fromIndex),
      indicatorIndex: null,
    };
  };

  const updatePointerTarget = (
    drag: ActivePointerDrag,
    pointer: { x: number; y: number },
    listRect: WindowRect,
  ) => {
    const dest = resolvePointerDestination(drag, pointer, listRect);
    if (!dest) return;
    if (feedback === "indicator") {
      drag.targetIndex = dest.targetIndex;
      setIndicatorState(
        dest.indicatorIndex === null
          ? null
          : {
              index: dest.indicatorIndex,
              offset: computeIndicatorOffset(drag.slots, dest.indicatorIndex),
            },
      );
      return;
    }
    if (dest.targetIndex !== drag.targetIndex) {
      drag.targetIndex = dest.targetIndex;
      applyDisplacements(drag.slots, drag.fromIndex, dest.targetIndex);
    }
  };

  return {
    syncProps: (next: {
      axis: ScrollAxis;
      feedback: SortableFeedback;
      keys: readonly string[];
      disabled: boolean;
      onCommitReorder?: SortableControllerConfig["onCommitReorder"];
      onExternalDrop?: SortableControllerConfig["onExternalDrop"];
    }) => {
      const keysChanged =
        keys.length !== next.keys.length || keys.some((k, i) => k !== next.keys[i]);
      axis = next.axis;
      feedback = next.feedback;
      keys = next.keys;
      disabled = next.disabled;
      if (next.onCommitReorder) onCommitReorder = next.onCommitReorder;
      onExternalDrop = next.onExternalDrop;
      keyboard.syncList({ keys, axis, disabled });
      if (keysChanged && externalHover) {
        externalHover.slotsDirty = true;
      }
      if (disabled && (activeDrag || externalHover)) {
        cancelActiveDrag();
      }
    },

    reportRowLayout: (key: string, box: RowLayoutBox) => {
      const prev = rowLayouts.get(key);
      const changed =
        !prev ||
        prev.x !== box.x ||
        prev.y !== box.y ||
        prev.width !== box.width ||
        prev.height !== box.height;
      rowLayouts.set(key, box);
      if (activeDrag) {
        if (changed || activeDrag.slots.length < activeDrag.dragStartKeys.length) {
          activeDrag.slotsDirty = true;
        }
        tryResolvePreviewAnchor(activeDrag);
      }
      if (externalHover && (changed || externalHover.slots.length < keys.length)) {
        externalHover.slotsDirty = true;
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

    isOwnDragActive: (): boolean => activeDrag !== null,

    beginDrag: (itemKey: string, fromIndex: number): number => {
      keyboard.cancel();
      externalHover = null;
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
        activeRawRect: null,
        pendingRowRects: new Map(),
        slots: buildSlotsFromLayouts(keys),
        slotsDirty: false,
      };
      return dragSeq;
    },

    beginExternalHover: (): number => {
      if (activeDrag) return activeDrag.dragSeq;
      const hoverSeq = ++dragSeqCounter;
      externalHover = {
        hoverSeq,
        snapshotListRect: null,
        liveListRect: null,
        hasLiveTargetRect: false,
        hasScrolledSinceBegin: false,
        pendingRowRects: new Map(),
        slots: buildSlotsFromLayouts(keys),
        slotsDirty: false,
        lastPointer: null,
      };
      return hoverSeq;
    },

    resetMeasurementsForResize: (): number | null => {
      if (activeDrag) {
        activeDrag.snapshotListRect = null;
        activeDrag.hasScrolledSinceBegin = false;
        activeDrag.pendingRowRects.clear();
        activeDrag.slotsDirty = true;
        return activeDrag.dragSeq;
      }
      if (externalHover) {
        externalHover.snapshotListRect = null;
        externalHover.hasScrolledSinceBegin = false;
        externalHover.pendingRowRects.clear();
        externalHover.slotsDirty = true;
        return externalHover.hoverSeq;
      }
      return null;
    },

    applyMeasuredListRect: (dragSeq: number, rect: WindowRect | null) => {
      if (!isValidRect(rect)) return;
      const copy = { ...rect };
      if (activeDrag && activeDrag.dragSeq === dragSeq) {
        if (!activeDrag.snapshotListRect) {
          activeDrag.snapshotListRect = copy;
          drainPendingRowRects(activeDrag);
        }
        // Never overwrite a live (potentially scroll-shifted) targetRect from DragSession.
        if (!activeDrag.hasLiveTargetRect) {
          activeDrag.liveListRect = copy;
        }
        tryResolvePreviewAnchor(activeDrag);
        return;
      }
      if (externalHover && externalHover.hoverSeq === dragSeq) {
        if (!externalHover.snapshotListRect) {
          externalHover.snapshotListRect = copy;
          drainPendingRowRects(externalHover);
        }
        if (!externalHover.hasLiveTargetRect) {
          externalHover.liveListRect = copy;
        }
        if (externalHover.lastPointer && externalHover.liveListRect) {
          const next = resolveExternalInsertion(
            externalHover,
            externalHover.lastPointer,
            externalHover.liveListRect,
          );
          setIndicatorState({ index: next.insertionIndex, offset: next.offset });
        }
      }
    },

    applyMeasuredRowRect: (dragSeq: number, itemKey: string, rect: WindowRect | null) => {
      if (!isValidRect(rect)) return;
      const copy = { ...rect };
      if (activeDrag && activeDrag.dragSeq === dragSeq) {
        if (activeDrag.hasScrolledSinceBegin) return;
        if (itemKey === activeDrag.key) {
          activeDrag.activeRawRect = copy;
        }
        if (activeDrag.snapshotListRect) {
          storeRelativeRowRect(activeDrag.snapshotListRect, itemKey, copy);
          activeDrag.slotsDirty = true;
        } else {
          activeDrag.pendingRowRects.set(itemKey, copy);
        }
        tryResolvePreviewAnchor(activeDrag);
        return;
      }
      if (externalHover && externalHover.hoverSeq === dragSeq) {
        if (externalHover.hasScrolledSinceBegin) return;
        if (externalHover.snapshotListRect) {
          storeRelativeRowRect(externalHover.snapshotListRect, itemKey, copy);
          externalHover.slotsDirty = true;
        } else {
          externalHover.pendingRowRects.set(itemKey, copy);
        }
        if (externalHover.lastPointer && externalHover.liveListRect) {
          const next = resolveExternalInsertion(
            externalHover,
            externalHover.lastPointer,
            externalHover.liveListRect,
          );
          setIndicatorState({ index: next.insertionIndex, offset: next.offset });
        }
      }
    },

    updateFromDropContext: (ctx: DropContext) => {
      if (!isValidRect(ctx.targetRect)) return;
      const nextRect = { ...ctx.targetRect };
      if (activeDrag) {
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
        return;
      }

      const hover = ensureExternalHover();
      if (
        hover.liveListRect &&
        (hover.liveListRect.x !== nextRect.x || hover.liveListRect.y !== nextRect.y)
      ) {
        hover.hasScrolledSinceBegin = true;
      }
      hover.hasLiveTargetRect = true;
      hover.liveListRect = nextRect;
      hover.lastPointer = { x: ctx.pointer.x, y: ctx.pointer.y };
      const next = resolveExternalInsertion(hover, ctx.pointer, nextRect);
      setIndicatorState({ index: next.insertionIndex, offset: next.offset });
    },

    handleLeave: () => {
      if (activeDrag) {
        activeDrag.targetIndex = activeDrag.fromIndex;
        resetDisplacements();
        setIndicatorState(null);
        return;
      }
      if (externalHover) {
        externalHover = null;
        setIndicatorState(null);
      }
    },

    handleDrop: (ctx: DropContext) => {
      if (activeDrag) {
        const drag = activeDrag;
        const rect = isValidRect(ctx.targetRect) ? ctx.targetRect : drag.liveListRect;
        const resolved = rect ? resolvePointerDestination(drag, ctx.pointer, rect) : null;
        const finalTarget = resolved ? resolved.targetIndex : drag.targetIndex;
        const { key, fromIndex, dragStartKeys } = drag;
        clearPointerDrag();
        if (finalTarget !== fromIndex) {
          onCommitReorder(key, fromIndex, finalTarget, dragStartKeys);
        }
        return;
      }

      const hover = externalHover ?? ensureExternalHover();
      const rect = isValidRect(ctx.targetRect) ? ctx.targetRect : hover.liveListRect;
      const insertionIndex = rect
        ? resolveExternalInsertion(hover, ctx.pointer, rect).insertionIndex
        : keys.length;
      externalHover = null;
      setIndicatorState(null);
      onExternalDrop?.(ctx.payload, insertionIndex);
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
