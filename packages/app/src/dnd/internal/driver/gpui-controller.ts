import type { DragSession } from "../session";
import { WEB_MOUSE_THRESHOLD_PX, type DragSourceConfig } from "./controllers";

export const GPUI_DRAG_THRESHOLD_PX = WEB_MOUSE_THRESHOLD_PX;

export type GpuiPointerDragCancelReason = "escape" | "blur" | "lost" | "replaced";

export interface GpuiPointerDragEvent {
  sessionId: number;
  windowId: number;
  tag: number | null;
  x: number;
  y: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export interface GpuiPointerDragCancelEvent extends GpuiPointerDragEvent {
  reason: GpuiPointerDragCancelReason;
}

export interface GpuiPointerDragHandlers {
  onMove?: (event: GpuiPointerDragEvent) => void;
  onUp?: (event: GpuiPointerDragEvent) => void;
  onCancel?: (event: GpuiPointerDragCancelEvent) => void;
}

export interface GpuiPointerDragStartOptions {
  tag?: number | null;
  windowId?: number;
}

export interface GpuiPointerDragHandle {
  readonly sessionId: number;
  stop(): void;
}

export interface GpuiPointerDragApi {
  start(
    handlers: GpuiPointerDragHandlers,
    options?: GpuiPointerDragStartOptions,
  ): GpuiPointerDragHandle | null;
}

export interface GpuiPointerSample {
  pointerId: number;
  button: number;
  buttons: number;
  pageX: number;
  pageY: number;
}

export interface GpuiPointerHost {
  startPointerDrag: GpuiPointerDragApi["start"];
  resolveTag: () => number | null;
}

export function createGpuiPointerController(
  session: DragSession,
  host: GpuiPointerHost,
  initial: DragSourceConfig,
) {
  let cfg = initial;
  let phase: "idle" | "pending" | "active" = "idle";
  let pid: number | null = null;
  let dragId: number | null = null;
  let captureSeq = 0;
  let captureToken = 0;
  let captureHandle: GpuiPointerDragHandle | null = null;
  let start = { x: 0, y: 0 };

  const reset = () => {
    const handle = captureHandle;
    captureHandle = null;
    captureToken = 0;
    pid = null;
    dragId = null;
    phase = "idle";
    handle?.stop();
  };

  const cancel = () => {
    const ownedDragId = dragId;
    reset();
    if (ownedDragId !== null) session.cancel(ownedDragId);
  };

  const arm = (x: number, y: number) => {
    if (phase !== "pending" || pid === null) return;
    const token = ++captureSeq;
    captureToken = token;
    phase = "active";

    let handle: GpuiPointerDragHandle | null = null;
    try {
      handle = host.startPointerDrag(
        {
          onMove: (event) => {
            if (captureToken !== token || dragId === null) return;
            session.move(dragId, event.x, event.y);
          },
          onUp: (event) => {
            if (captureToken !== token) return;
            const ownedDragId = dragId;
            // Native PointerDrag auto-cleans listeners on up.
            captureHandle = null;
            reset();
            if (ownedDragId !== null) session.drop(ownedDragId, { x: event.x, y: event.y });
          },
          onCancel: () => {
            if (captureToken !== token) return;
            // Native PointerDrag auto-cleans listeners on cancel.
            captureHandle = null;
            cancel();
          },
        },
        { tag: host.resolveTag() },
      );
    } catch {
      reset();
      return;
    }

    if (!handle) {
      if (captureToken === token) reset();
      return;
    }
    if (captureToken !== token) {
      handle.stop();
      return;
    }

    captureHandle = handle;
    const id = session.activate({
      ...cfg,
      sourceId: cfg.id,
      pointer: { x, y },
      onRevoke: reset,
    });
    if (captureToken === token && session.getStatus() === "active") {
      dragId = id;
    } else if (captureToken === token) {
      reset();
    }
  };

  return {
    updateConfig: (next: DragSourceConfig) => {
      cfg = next;
      if (next.disabled && phase !== "idle") cancel();
    },
    onPointerDown: (sample: GpuiPointerSample, fromHandle: boolean) => {
      if (cfg.disabled || phase !== "idle" || (cfg.handleOnly && !fromHandle)) return;
      if (sample.button !== 0) return;
      phase = "pending";
      pid = sample.pointerId;
      start = { x: sample.pageX, y: sample.pageY };
    },
    onPointerMove: (sample: GpuiPointerSample) => {
      // Once active, PointerDrag owns move/up/cancel; ignore View events (including takeover cancel).
      if (phase !== "pending" || sample.pointerId !== pid) return;
      if ((sample.buttons & 1) === 0) {
        reset();
        return;
      }
      if (Math.hypot(sample.pageX - start.x, sample.pageY - start.y) >= GPUI_DRAG_THRESHOLD_PX) {
        arm(sample.pageX, sample.pageY);
      }
    },
    onPointerUp: (sample: GpuiPointerSample) => {
      if (phase === "pending" && sample.pointerId === pid) reset();
    },
    onPointerCancel: (pointerId: number) => {
      if (phase === "pending" && pointerId === pid) reset();
    },
    dispose: cancel,
  };
}

export type GpuiPointerController = ReturnType<typeof createGpuiPointerController>;
