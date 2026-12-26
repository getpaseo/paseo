import type { DragAxis, DragEndResult, DragPayload, DragPointer } from "../types";
import { createAutoScroller, type AutoScrollScheduler } from "./auto-scroll";
import { buildDropContext, hitTestTargets } from "./hit-test";
import type { MeasureNodeFn } from "./measure";
import { createDragRegistry } from "./registry";
import type {
  DragActivationInput,
  DragPreviewSnapshot,
  DragSessionState,
  OverlayPositionSink,
  SnapshottedDropTarget,
} from "./types";

const IDLE_STATE: DragSessionState = { status: "idle" };

export interface DragSessionOptions {
  readonly measureNode?: MeasureNodeFn;
  readonly scheduler?: AutoScrollScheduler;
  readonly overlaySink?: OverlayPositionSink;
}

function applyAxis(axis: DragAxis, sx: number, sy: number, rx: number, ry: number): DragPointer {
  const x = axis === "vertical" ? sx : rx;
  const y = axis === "horizontal" ? sy : ry;
  return { x, y, dx: x - sx, dy: y - sy };
}

export function createDragSession(options: DragSessionOptions = {}) {
  const registry = createDragRegistry({ measureNode: options.measureNode });
  const listeners = new Set<() => void>();
  let state: DragSessionState = IDLE_STATE;
  let overlaySink: OverlayPositionSink | null = options.overlaySink ?? null;
  let nextDragId = 1;
  let pointer: DragPointer = { x: 0, y: 0, dx: 0, dy: 0 };
  let activeCleanup: (() => void) | null = null;
  let activeOnDragEnd: ((result: DragEndResult) => void) | null = null;
  let activeHovered: SnapshottedDropTarget | null = null;
  let previewSnapshot: DragPreviewSnapshot | null = null;

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function evaluateHitTest(): void {
    if (state.status !== "active") return;
    const hit = hitTestTargets(registry.getSnapshottedTargets(), pointer, state.payload);
    const previous = activeHovered;
    if ((previous?.id ?? null) !== (hit?.id ?? null)) {
      activeHovered = hit;
      state = { ...state, hoveredTargetId: hit?.id ?? null };
      emit();
      previous?.registration.onLeave?.();
      if (hit) {
        const ctx = buildDropContext(hit, state.payload, pointer);
        hit.registration.onEnter?.(ctx);
        hit.registration.onMove?.(ctx);
      }
      return;
    }
    if (hit) hit.registration.onMove?.(buildDropContext(hit, state.payload, pointer));
  }

  const autoScroller = createAutoScroller({
    getContainers: () => registry.getSnapshottedScrollContainers(),
    scheduler: options.scheduler,
    onScrollDelta({ containerId, deltaX, deltaY }) {
      if (state.status !== "active") return;
      registry.shiftTargetsInScrollContainer(containerId, deltaX, deltaY);
      evaluateHitTest();
    },
  });

  function clearPendingCleanup(): void {
    const prev = activeCleanup;
    activeCleanup = null;
    prev?.();
  }

  function resetActive() {
    const previousHovered = activeHovered;
    const cleanup = activeCleanup;
    const onDragEnd = activeOnDragEnd;
    autoScroller.stop();
    registry.clearSnapshots();
    activeCleanup = null;
    activeOnDragEnd = null;
    activeHovered = null;
    previewSnapshot = null;
    state = IDLE_STATE;
    overlaySink?.setActive(false);
    emit();
    cleanup?.();
    return { previousHovered, onDragEnd };
  }

  return {
    registry,
    getState: (): DragSessionState => state,
    getPointer: (): DragPointer => pointer,
    getPreviewSnapshot: (): DragPreviewSnapshot | null => previewSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setOverlaySink(sink: OverlayPositionSink | null) {
      overlaySink = sink;
    },
    beginPending(input: {
      sourceId: string;
      startX: number;
      startY: number;
      cleanup?: () => void;
    }): boolean {
      if (state.status === "active") return false;
      if (state.status === "pending") clearPendingCleanup();
      state = {
        status: "pending",
        sourceId: input.sourceId,
        startX: input.startX,
        startY: input.startY,
      };
      activeCleanup = input.cleanup ?? null;
      return true;
    },
    cancelPending(sourceId: string): void {
      if (state.status !== "pending" || state.sourceId !== sourceId) return;
      state = IDLE_STATE;
      clearPendingCleanup();
    },
    activate(input: DragActivationInput): boolean {
      if (state.status === "active") return false;
      if (state.status === "pending" && state.sourceId !== input.sourceId) clearPendingCleanup();
      const dragId = nextDragId++;
      pointer = { x: input.startX, y: input.startY, dx: 0, dy: 0 };
      activeCleanup = input.cleanup ?? null;
      activeOnDragEnd = input.onDragEnd ?? null;
      activeHovered = null;
      previewSnapshot = input.renderPreview
        ? { dragId, payload: input.payload, renderPreview: input.renderPreview }
        : null;
      state = {
        status: "active",
        dragId,
        sourceId: input.sourceId,
        payload: input.payload,
        axis: input.axis ?? "both",
        startX: input.startX,
        startY: input.startY,
        hoveredTargetId: null,
        renderPreview: input.renderPreview,
      };
      registry.snapshotForDrag({
        dragId,
        payload: input.payload,
        onAsyncSnapshotReady(readyDragId) {
          if (state.status !== "active" || state.dragId !== readyDragId) return;
          evaluateHitTest();
          autoScroller.updatePointer(pointer.x, pointer.y);
        },
      });
      overlaySink?.setPosition(pointer.x, pointer.y);
      overlaySink?.setActive(true);
      emit();
      input.onDragStart?.(input.payload);
      if (state.status === "active" && state.dragId === dragId) {
        evaluateHitTest();
        autoScroller.updatePointer(pointer.x, pointer.y);
      }
      return true;
    },
    move(rawX: number, rawY: number): void {
      if (state.status !== "active") return;
      pointer = applyAxis(state.axis, state.startX, state.startY, rawX, rawY);
      overlaySink?.setPosition(pointer.x, pointer.y);
      autoScroller.updatePointer(pointer.x, pointer.y);
      evaluateHitTest();
    },
    drop(): boolean {
      if (state.status !== "active") return false;
      const activePayload: DragPayload = state.payload;
      const finalPointer: DragPointer = { ...pointer };
      const hit = hitTestTargets(registry.getSnapshottedTargets(), finalPointer, activePayload);
      const { previousHovered, onDragEnd } = resetActive();
      if (previousHovered && (!hit || hit.id !== previousHovered.id))
        previousHovered.registration.onLeave?.();
      if (hit) {
        hit.registration.onDrop(buildDropContext(hit, activePayload, finalPointer));
        hit.registration.onLeave?.();
      }
      onDragEnd?.({ payload: activePayload, dropped: hit !== null });
      return hit !== null;
    },
    cancel(): void {
      if (state.status === "idle") return;
      if (state.status === "pending") {
        state = IDLE_STATE;
        clearPendingCleanup();
        return;
      }
      const activePayload: DragPayload = state.payload;
      const { previousHovered, onDragEnd } = resetActive();
      previousHovered?.registration.onLeave?.();
      onDragEnd?.({ payload: activePayload, dropped: false });
    },
    cancelSource(sourceId: string): void {
      if (state.status !== "idle" && state.sourceId === sourceId) this.cancel();
    },
    notifyExternalScroll(containerId: string, nextOffset: number): void {
      if (state.status === "active" && registry.syncExternalScrollOffset(containerId, nextOffset))
        evaluateHitTest();
    },
  };
}

export type DragSession = ReturnType<typeof createDragSession>;
