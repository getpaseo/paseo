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
  /**
   * Commits a reorder. Return `true` when the host will reconcile row displacements atomically
   * with the reordered commit (e.g. fresh epoch transform hosts on Fabric or post-commit
   * `resetDisplacements()`), or `false`/`void` to reset displacements immediately.
   */
  onCommitReorder: (
    movedKey: string,
    fromIndex: number,
    toIndex: number,
    dragStartKeys: readonly string[],
  ) => boolean | void;
  onExternalDrop?: (payload: DragPayload, insertionIndex: number) => void;
}

interface MeasuredListTrack {
  seq: number;
  snapshotListRect: WindowRect | null;
  liveListRect: WindowRect | null;
  hasLiveTargetRect: boolean;
  hasScrolledSinceBegin: boolean;
  pendingRowRects: Map<string, WindowRect>;
  slots: SortableItemSlot[];
  slotsDirty: boolean;
}

interface ActivePointerDrag extends MeasuredListTrack {
  ownedDragId: number | null;
  key: string;
  fromIndex: number;
  targetIndex: number;
  dragStartKeys: readonly string[];
  startPointer: { x: number; y: number } | null;
  anchorSource: "none" | "live-layout" | "snapshot-layout" | "measured";
  activeRawRect: WindowRect | null;
}

interface ExternalHoverDrag extends MeasuredListTrack {
  lastPointer: { x: number; y: number } | null;
}

function createMeasuredListTrack(seq: number, slots: SortableItemSlot[]): MeasuredListTrack {
  return {
    seq,
    snapshotListRect: null,
    liveListRect: null,
    hasLiveTargetRect: false,
    hasScrolledSinceBegin: false,
    pendingRowRects: new Map(),
    slots,
    slotsDirty: false,
  };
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
    for (let i = 0; i < orderedKeys.length; i += 1) {
      const key = orderedKeys[i];
      if (key === undefined) continue;
      const box = rowLayouts.get(key);
      if (!box) continue;
      slots.push({
        key,
        index: i,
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
    if (drag.anchorSource === "measured" || drag.anchorSource === "snapshot-layout") return;
    const listRect = drag.snapshotListRect ?? drag.liveListRect;
    const nextSource = drag.snapshotListRect ? "snapshot-layout" : "live-layout";
    if (!listRect || drag.anchorSource === nextSource) return;
    const layout = rowLayouts.get(drag.key);
    if (!layout) return;
    drag.anchorSource = nextSource;
    setPreviewAnchor({
      width: layout.width,
      height: layout.height,
      offsetX: listRect.x + layout.x - drag.startPointer.x,
      offsetY: listRect.y + layout.y - drag.startPointer.y,
    });
  };

  const clearPointerDrag = (options?: { resetOffsets?: boolean }) => {
    activeDrag = null;
    externalHover = null;
    if (options?.resetOffsets !== false) {
      resetDisplacements();
    }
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

  const resetTrackForResize = (track: MeasuredListTrack): number => {
    track.snapshotListRect = null;
    track.hasScrolledSinceBegin = false;
    track.pendingRowRects.clear();
    track.slotsDirty = true;
    return track.seq;
  };

  const applyTrackListRect = (track: MeasuredListTrack, rect: WindowRect): void => {
    if (!track.snapshotListRect) {
      track.snapshotListRect = rect;
      drainPendingRowRects(track);
    }
    // Never overwrite a live (potentially scroll-shifted) targetRect from DragSession.
    if (!track.hasLiveTargetRect) {
      track.liveListRect = rect;
    }
  };

  const applyTrackRowRect = (
    track: MeasuredListTrack,
    itemKey: string,
    rect: WindowRect,
  ): boolean => {
    if (track.hasScrolledSinceBegin) return false;
    if (track.snapshotListRect) {
      storeRelativeRowRect(track.snapshotListRect, itemKey, rect);
      track.slotsDirty = true;
    } else {
      track.pendingRowRects.set(itemKey, rect);
    }
    return true;
  };

  const applyTrackLiveRect = (track: MeasuredListTrack, nextRect: WindowRect): void => {
    if (
      track.liveListRect &&
      (track.liveListRect.x !== nextRect.x || track.liveListRect.y !== nextRect.y)
    ) {
      track.hasScrolledSinceBegin = true;
    }
    track.hasLiveTargetRect = true;
    track.liveListRect = nextRect;
  };

  const getActiveTrack = (): MeasuredListTrack | null => activeDrag ?? externalHover;

  const getTrackForSeq = (seq: number): MeasuredListTrack | null => {
    const track = getActiveTrack();
    return track && track.seq === seq ? track : null;
  };

  const refreshExternalIndicator = (hover: ExternalHoverDrag): void => {
    if (!hover.lastPointer || !hover.liveListRect) return;
    const next = resolveExternalInsertion(hover, hover.lastPointer, hover.liveListRect);
    setIndicatorState({ index: next.insertionIndex, offset: next.offset });
  };

  const startExternalHover = (): ExternalHoverDrag => {
    externalHover = {
      ...createMeasuredListTrack(++dragSeqCounter, buildSlotsFromLayouts(keys)),
      lastPointer: null,
    };
    return externalHover;
  };

  const commitReorder = (
    movedKey: string,
    fromIndex: number,
    toIndex: number,
    startKeys: readonly string[],
  ) => {
    const deferred = onCommitReorder(movedKey, fromIndex, toIndex, startKeys) === true;
    if (!deferred) {
      resetDisplacements();
    }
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
      setIndicatorState(null);
      commitReorder(movedKey, fromIndex, toIndex, liftKeys);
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
        drag.dragStartKeys.length,
      );
      return {
        targetIndex,
        indicatorIndex: targetIndex === drag.fromIndex ? null : insertionIndex,
      };
    }
    let activeBounds: { start: number; end: number } | undefined;
    if (
      previewAnchor &&
      (drag.anchorSource === "measured" || drag.anchorSource === "snapshot-layout")
    ) {
      const start =
        axis === "vertical"
          ? localPointer + previewAnchor.offsetY
          : localPointer + previewAnchor.offsetX;
      const size = axis === "vertical" ? previewAnchor.height : previewAnchor.width;
      activeBounds = { start, end: start + size };
    }
    return {
      targetIndex: computeTargetIndex(localPointer, drag.slots, drag.fromIndex, activeBounds),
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
      if (keysChanged) {
        const keySet = new Set(next.keys);
        for (const existingKey of rowLayouts.keys()) {
          if (!keySet.has(existingKey)) {
            rowLayouts.delete(existingKey);
          }
        }
        if (activeDrag && !keySet.has(activeDrag.key)) {
          cancelActiveDrag();
          return;
        }
        if (externalHover) {
          externalHover.slotsDirty = true;
        }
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
      if (feedback !== "displace") return;
      if (activeDrag && activeDrag.targetIndex !== activeDrag.fromIndex) {
        if (activeDrag.slotsDirty || activeDrag.slots.length === 0) {
          activeDrag.slots = buildSlotsFromLayouts(activeDrag.dragStartKeys);
          activeDrag.slotsDirty = false;
        }
        const shifts = computeSiblingDisplacements(
          activeDrag.slots,
          activeDrag.fromIndex,
          activeDrag.targetIndex,
        );
        const shift = shifts.get(key) ?? 0;
        if (shift !== 0) {
          initial.writeDisplacement(cell, shift, false);
        }
        return;
      }
      const kb = keyboard.getState();
      if (kb.activeKey !== null && kb.currentIndex !== kb.originIndex) {
        const shifts = computeSiblingDisplacements(
          buildSlotsFromLayouts(keys),
          kb.originIndex,
          kb.currentIndex,
          { includeActive: true },
        );
        const shift = shifts.get(key) ?? 0;
        if (shift !== 0) {
          initial.writeDisplacement(cell, shift, false);
        }
      }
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
        ...createMeasuredListTrack(dragSeq, buildSlotsFromLayouts(keys)),
        ownedDragId: ownsSession ? activeSessionDrag.dragId : null,
        key: itemKey,
        fromIndex,
        targetIndex: fromIndex,
        dragStartKeys: keys.slice(),
        startPointer: ownsSession ? { ...activeSessionDrag.startPointer } : null,
        anchorSource: "none",
        activeRawRect: null,
      };
      return dragSeq;
    },

    beginExternalHover: (): number => {
      if (activeDrag) return activeDrag.seq;
      return startExternalHover().seq;
    },

    resetMeasurementsForResize: (): number | null => {
      const track = getActiveTrack();
      return track ? resetTrackForResize(track) : null;
    },

    applyMeasuredListRect: (dragSeq: number, rect: WindowRect | null) => {
      if (!isValidRect(rect)) return;
      const track = getTrackForSeq(dragSeq);
      if (!track) return;
      applyTrackListRect(track, { ...rect });
      if (track === activeDrag) {
        tryResolvePreviewAnchor(activeDrag);
      } else if (track === externalHover) {
        refreshExternalIndicator(externalHover);
      }
    },

    applyMeasuredRowRect: (dragSeq: number, itemKey: string, rect: WindowRect | null) => {
      if (!isValidRect(rect)) return;
      const track = getTrackForSeq(dragSeq);
      if (!track) return;
      const copy = { ...rect };
      if (!applyTrackRowRect(track, itemKey, copy)) return;
      if (track === activeDrag) {
        if (itemKey === activeDrag.key) {
          activeDrag.activeRawRect = copy;
        }
        tryResolvePreviewAnchor(activeDrag);
      } else if (track === externalHover) {
        refreshExternalIndicator(externalHover);
      }
    },

    updateFromDropContext: (ctx: DropContext) => {
      if (!isValidRect(ctx.targetRect)) return;
      const nextRect = { ...ctx.targetRect };
      if (activeDrag) {
        applyTrackLiveRect(activeDrag, nextRect);
        tryResolvePreviewAnchor(activeDrag);
        updatePointerTarget(activeDrag, ctx.pointer, nextRect);
        return;
      }

      const hover = externalHover ?? startExternalHover();
      applyTrackLiveRect(hover, nextRect);
      hover.lastPointer = { x: ctx.pointer.x, y: ctx.pointer.y };
      refreshExternalIndicator(hover);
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
        if (finalTarget !== fromIndex) {
          clearPointerDrag({ resetOffsets: false });
          commitReorder(key, fromIndex, finalTarget, dragStartKeys);
          return;
        }
        clearPointerDrag();
        return;
      }

      const hover = externalHover ?? startExternalHover();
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

    resetDisplacements,
    cancelActiveDrag,

    getLiveListRect: (): WindowRect | null => activeDrag?.liveListRect ?? null,
    getPreviewAnchor: (): PreviewAnchor | null => previewAnchor,
    subscribePreviewAnchor: (fn: () => void) => subscribe(previewListeners, fn),

    getIndicatorState: (): IndicatorState | null => indicatorState,
    subscribeIndicator: (fn: () => void) => subscribe(indicatorListeners, fn),

    isKeyboardLifted: (itemKey: string): boolean => keyboard.getState().activeKey === itemKey,
    hasActiveKeyboardLift: (): boolean => keyboard.getState().activeKey !== null,
    cancelKeyboardLift: () => keyboard.cancel(),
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
