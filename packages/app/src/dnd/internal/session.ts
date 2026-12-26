import type { DragAxis, DragEndResult, DragPayload, DragPointer } from "../types";
import { createAutoScroller, type AutoScrollScheduler } from "./auto-scroll";
import { buildDropContext, hitTestTargets } from "./hit-test";
import type { MeasureNodeFn } from "./measure";
import { createDragRegistry } from "./registry";
import type {
  DragActivationInput,
  DragPreviewSnapshot,
  DragSessionState,
  DropTargetRegistrationInput,
  OverlayPositionSink,
  RegistrationHandle,
  ScrollContainerRegistrationInput,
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
  let pendingCleanup: (() => void) | null = null;
  let activeCleanup: (() => void) | null = null;
  let activeOnDragEnd: ((result: DragEndResult) => void) | null = null;
  let activeHovered: SnapshottedDropTarget | null = null;
  let previewSnapshot: DragPreviewSnapshot | null = null;

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function releasePendingCleanup(): void {
    const cleanup = pendingCleanup;
    pendingCleanup = null;
    cleanup?.();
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
    onApplyScrollOffset(container, nextOffset) {
      if (state.status !== "active") return false;
      if (!registry.applyScrollOffset(container.id, nextOffset)) return false;
      container.registration.scrollTo(nextOffset);
      evaluateHitTest();
      return true;
    },
  });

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
    registerTarget(
      input: DropTargetRegistrationInput,
    ): RegistrationHandle<DropTargetRegistrationInput> {
      const handle = registry.registerTarget(input);
      return {
        update(next) {
          handle.update(next);
          if (state.status === "active") evaluateHitTest();
        },
        unregister() {
          const wasHovered = activeHovered?.id === input.id;
          handle.unregister();
          if (wasHovered && state.status === "active") {
            activeHovered = null;
            state = { ...state, hoveredTargetId: null };
            emit();
            evaluateHitTest();
          }
        },
      };
    },

    registerScrollContainer(
      input: ScrollContainerRegistrationInput,
    ): RegistrationHandle<ScrollContainerRegistrationInput> {
      const handle = registry.registerScrollContainer(input);
      return {
        update(next) {
          handle.update(next);
          if (state.status === "active") autoScroller.updatePointer(pointer.x, pointer.y);
        },
        unregister() {
          handle.unregister();
          if (state.status === "active") autoScroller.updatePointer(pointer.x, pointer.y);
        },
      };
    },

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
      if (state.status === "pending") releasePendingCleanup();
      state = {
        status: "pending",
        sourceId: input.sourceId,
        startX: input.startX,
        startY: input.startY,
      };
      pendingCleanup = input.cleanup ?? null;
      return true;
    },

    cancelPending(sourceId: string): void {
      if (state.status !== "pending" || state.sourceId !== sourceId) return;
      state = IDLE_STATE;
      releasePendingCleanup();
    },

    activate(input: DragActivationInput): boolean {
      if (state.status === "active") return false;
      // Pending phase always ends on activation; release any pending-only listeners before
      // installing active-drag resources.
      if (state.status === "pending") releasePendingCleanup();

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

      void registry.snapshotForDrag({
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
      if (previousHovered && (!hit || hit.id !== previousHovered.id)) {
        previousHovered.registration.onLeave?.();
      }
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
        releasePendingCleanup();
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
      if (state.status === "active" && registry.applyScrollOffset(containerId, nextOffset)) {
        evaluateHitTest();
      }
    },
  };
}

export type DragSession = ReturnType<typeof createDragSession>;
