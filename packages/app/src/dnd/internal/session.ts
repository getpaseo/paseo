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
  let activeDispatchDragEnd: ((dropped: boolean) => void) | null = null;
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
        hit.registration.dispatchEnter(ctx);
        hit.registration.dispatchMove(ctx);
      }
      return;
    }
    if (hit) hit.registration.dispatchMove(buildDropContext(hit, state.payload, pointer));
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
    const dispatchDragEnd = activeDispatchDragEnd;
    autoScroller.stop();
    registry.clearSnapshots();
    activeCleanup = null;
    activeDispatchDragEnd = null;
    activeHovered = null;
    previewSnapshot = null;
    state = IDLE_STATE;
    overlaySink?.setActive(false);
    emit();
    cleanup?.();
    return { previousHovered, dispatchDragEnd };
  }

  return {
    registerTarget<P extends DragPayload>(
      input: DropTargetRegistrationInput<P>,
    ): RegistrationHandle<DropTargetRegistrationInput<P>> {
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

    activate<P extends DragPayload>(input: DragActivationInput<P>): boolean {
      if (state.status === "active") return false;
      if (state.status === "pending") releasePendingCleanup();

      const dragId = nextDragId++;
      const payload = input.payload;
      const renderPreview = input.renderPreview;
      const onDragEnd = input.onDragEnd;

      pointer = { x: input.startX, y: input.startY, dx: 0, dy: 0 };
      activeCleanup = input.cleanup ?? null;
      activeDispatchDragEnd = onDragEnd
        ? (dropped: boolean) => onDragEnd({ payload, dropped } as DragEndResult<P>)
        : null;
      activeHovered = null;
      previewSnapshot = renderPreview ? { dragId, render: () => renderPreview(payload) } : null;
      state = {
        status: "active",
        dragId,
        sourceId: input.sourceId,
        payload,
        axis: input.axis ?? "both",
        startX: input.startX,
        startY: input.startY,
        hoveredTargetId: null,
      };

      const pendingSnapshot = registry.snapshotForDrag(dragId, payload);
      if (pendingSnapshot) {
        void pendingSnapshot.then(() => {
          if (state.status !== "active" || state.dragId !== dragId) return;
          evaluateHitTest();
          autoScroller.updatePointer(pointer.x, pointer.y);
          return;
        });
      }
      overlaySink?.setPosition(pointer.x, pointer.y);
      overlaySink?.setActive(true);
      emit();
      input.onDragStart?.(payload);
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
      const { previousHovered, dispatchDragEnd } = resetActive();
      if (previousHovered && (!hit || hit.id !== previousHovered.id)) {
        previousHovered.registration.onLeave?.();
      }
      if (hit) {
        hit.registration.dispatchDrop(buildDropContext(hit, activePayload, finalPointer));
        hit.registration.onLeave?.();
      }
      dispatchDragEnd?.(hit !== null);
      return hit !== null;
    },

    cancel(): void {
      if (state.status === "idle") return;
      if (state.status === "pending") {
        state = IDLE_STATE;
        releasePendingCleanup();
        return;
      }
      const { previousHovered, dispatchDragEnd } = resetActive();
      previousHovered?.registration.onLeave?.();
      dispatchDragEnd?.(false);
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
