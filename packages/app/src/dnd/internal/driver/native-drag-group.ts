import { createContext } from "react";
import type { DragSession } from "../session";
import {
  makeTimer,
  NATIVE_HOLD_MS,
  NATIVE_HOLD_SLOP_PX,
  type DragSourceConfig,
  type NativeDragHost,
} from "./controllers";

/**
 * Shared native drag controller for a list hosting one RNGH `Gesture.Pan()` across all rows so
 * `IsolatedBottomSheetModal`'s single `contentDragGesture` arbitrates every row cleanly.
 */
export function createNativeDragGroupController(session: DragSession, host: NativeDragHost) {
  let panId = 0;
  let pendingId: number | null = null;
  let activeId: number | null = null;
  let activeDragId: number | null = null;
  let activeSourceId: string | null = null;
  let scrollLocked = false;
  let terminalId: number | null = null;
  let candidate: { source: DragSourceConfig; x: number; y: number; fromHandle: boolean } | null =
    null;
  const timer = makeTimer(host);

  const stopHold = () => {
    timer.stop();
    pendingId = null;
  };
  const releaseActive = () => {
    if (activeId === null) return;
    activeId = activeDragId = activeSourceId = null;
    host.disarmOnUI();
    if (scrollLocked) {
      scrollLocked = false;
      host.setContentDragActive(false);
    }
  };
  const startHold = (sid: number, source: DragSourceConfig, x: number, y: number) => {
    if (source.disabled) return;
    stopHold();
    pendingId = sid;
    timer.start(() => {
      if (pendingId !== sid || terminalId === sid || source.disabled) return;
      pendingId = null;
      activeId = sid;
      activeSourceId = source.id;
      const id = session.activate({
        ...source,
        sourceId: source.id,
        pointer: { x, y },
        driverOwnsOverlay: true,
        onRevoke: () => void (activeId === sid && releaseActive()),
      });
      if (activeId === sid && session.getStatus() === "active") {
        activeDragId = id;
        scrollLocked = true;
        host.triggerHaptic();
        host.setContentDragActive(true);
        host.markArmedOnUI(sid, x, y);
      } else {
        releaseActive();
      }
    }, NATIVE_HOLD_MS);
  };
  const finish = (sid: number, dropAt: { x: number; y: number } | null) => {
    if (pendingId === sid) stopHold();
    candidate = null;
    if (terminalId === sid) return;
    terminalId = sid;
    if (activeId !== sid) return;
    const ownedDragId = activeDragId;
    releaseActive();
    if (ownedDragId === null) return;
    if (dropAt) session.drop(ownedDragId, dropAt);
    else session.cancel(ownedDragId);
  };
  const dispose = () => {
    stopHold();
    candidate = null;
    if (activeId !== null) finish(activeId, null);
  };

  return {
    beginPanTouch: (sid: number, x: number, y: number) => {
      if (activeId !== null) return;
      stopHold();
      panId = sid;
      if (!candidate || candidate.source.disabled) return;
      if (candidate.source.handleOnly && !candidate.fromHandle) return;
      startHold(sid, candidate.source, candidate.x || x, candidate.y || y);
    },
    onSourceTouch: (
      source: DragSourceConfig,
      fromHandle: boolean,
      kind: "start" | "move" | "end",
      x = 0,
      y = 0,
    ) => {
      if (kind === "start") {
        if (source.disabled || activeId !== null || (source.handleOnly && !fromHandle)) return;
        if (candidate?.fromHandle && !fromHandle) return;
        candidate = { source, x, y, fromHandle };
        if (panId > 0 && terminalId !== panId && pendingId !== panId)
          startHold(panId, source, x, y);
        return;
      }
      if (!candidate || candidate.source.id !== source.id) return;
      if (kind === "end" || Math.hypot(x - candidate.x, y - candidate.y) > NATIVE_HOLD_SLOP_PX) {
        candidate = null;
        if (activeId === null) stopHold();
      }
    },
    cancelSourceIfActive: (sourceId: string) => {
      if (candidate?.source.id === sourceId) {
        candidate = null;
        if (activeId === null) stopHold();
      }
      if (activeSourceId === sourceId && activeId !== null) finish(activeId, null);
    },
    failPendingOnScroll: (sid: number) => {
      if (pendingId === sid) {
        stopHold();
        candidate = null;
      }
    },
    move: (sid: number, x: number, y: number) => {
      if (activeId === sid && activeDragId !== null) session.move(activeDragId, x, y);
    },
    end: (sid: number, ok: boolean, x: number, y: number) => finish(sid, ok ? { x, y } : null),
    finalize: (sid: number) => finish(sid, null),
    dispose,
  };
}

export type NativeDragGroupController = ReturnType<typeof createNativeDragGroupController>;
export const NativeDragGroupContext = createContext<NativeDragGroupController | null>(null);
