import type { ReactNode, RefObject } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import type { SharedValue } from "react-native-reanimated";
import type { DragAxis } from "../../types";
import type { ActivateDragInput, DragSession } from "../session";

export const WEB_MOUSE_THRESHOLD_PX = 6;
export const WEB_TOUCH_HOLD_MS = 180;
export const WEB_TOUCH_SLOP_PX = 6;
export const NATIVE_HOLD_MS = 180;
export const NATIVE_HOLD_SLOP_PX = 4;
export type TimerHandle = ReturnType<typeof setTimeout> | number;

export interface DragSourceConfig extends Omit<
  ActivateDragInput,
  "sourceId" | "pointer" | "driverOwnsOverlay" | "onRevoke"
> {
  id: string;
  disabled: boolean;
  handleOnly: boolean;
  axis: DragAxis;
}
export interface PointerDriverHostProps {
  source: DragSourceConfig;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  session: DragSession;
  overlayX: SharedValue<number>;
  overlayY: SharedValue<number>;
  children: ReactNode;
}
export interface WebPointerSample {
  pointerId: number;
  pointerType: string;
  button: number;
  clientX: number;
  clientY: number;
}
interface TimerHost {
  setTimer?: (cb: () => void, ms: number) => TimerHandle;
  clearTimer?: (id: TimerHandle) => void;
}
export interface WebPointerHost extends TimerHost {
  capturePointer: (pointerId: number) => () => void;
  suspendSurfaces: () => () => void;
  bindTracking: (active: boolean) => void;
}
export interface NativeDragHost extends TimerHost {
  triggerHaptic: () => void;
  setContentDragActive: (active: boolean) => void;
  markArmedOnUI: (sessionId: number, startX: number, startY: number) => void;
  disarmOnUI: () => void;
}

function makeTimer(h: TimerHost) {
  let id: TimerHandle | null = null;
  const clear = h.clearTimer ?? ((t: TimerHandle) => clearTimeout(t));
  const set = h.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const stop = () => {
    if (id !== null) clear(id);
    id = null;
  };
  return {
    stop,
    start: (cb: () => void, ms: number) => {
      stop();
      id = set(() => {
        id = null;
        cb();
      }, ms);
    },
  };
}

export function createWebPointerController(
  session: DragSession,
  host: WebPointerHost,
  initial: DragSourceConfig,
) {
  let cfg = initial;
  let phase: "idle" | "pending" | "active" = "idle";
  let pid: number | null = null;
  let dragId: number | null = null;
  let ptype = "mouse";
  let start = { x: 0, y: 0 };
  let last = start;
  const timer = makeTimer(host);
  const cleanups: Array<() => void> = [];

  const reset = () => {
    timer.stop();
    cleanups.splice(0).forEach((fn) => fn());
    if (phase !== "idle") host.bindTracking(false);
    pid = null;
    dragId = null;
    phase = "idle";
  };
  const cancel = () => {
    const ownedDragId = dragId;
    reset();
    if (ownedDragId !== null) session.cancel(ownedDragId);
  };
  const arm = (x: number, y: number) => {
    if (phase !== "pending" || pid === null) return;
    timer.stop();
    phase = "active";
    cleanups.push(host.capturePointer(pid), host.suspendSurfaces());
    const id = session.activate({
      ...cfg,
      sourceId: cfg.id,
      pointer: { x, y },
      onRevoke: reset,
    });
    if (phase === "active" && session.getStatus() === "active") dragId = id;
    else reset();
  };

  return {
    updateConfig: (next: DragSourceConfig) => {
      cfg = next;
      if (next.disabled && phase !== "idle") cancel();
    },
    onPointerDown: (s: WebPointerSample, fromHandle: boolean) => {
      if (cfg.disabled || phase !== "idle" || (cfg.handleOnly && !fromHandle)) return;
      if (s.pointerType !== "touch" && s.button !== 0) return;
      phase = "pending";
      pid = s.pointerId;
      ptype = s.pointerType;
      start = last = { x: s.clientX, y: s.clientY };
      host.bindTracking(true);
      if (ptype === "touch") {
        const downId = pid;
        timer.start(() => {
          if (phase === "pending" && pid === downId) arm(last.x, last.y);
        }, WEB_TOUCH_HOLD_MS);
      }
    },
    onPointerMove: (s: WebPointerSample) => {
      if (s.pointerId !== pid) return;
      last = { x: s.clientX, y: s.clientY };
      if (phase === "active") {
        if (dragId !== null) session.move(dragId, s.clientX, s.clientY);
        return;
      }
      const d = Math.hypot(s.clientX - start.x, s.clientY - start.y);
      if (ptype === "touch") {
        if (d > WEB_TOUCH_SLOP_PX) reset();
      } else if (d >= WEB_MOUSE_THRESHOLD_PX) arm(s.clientX, s.clientY);
    },
    onPointerUp: (s: WebPointerSample) => {
      if (s.pointerId !== pid) return;
      const ownedDragId = dragId;
      reset();
      if (ownedDragId !== null) session.drop(ownedDragId, { x: s.clientX, y: s.clientY });
    },
    onPointerCancel: (id: number) => void (id === pid && cancel()),
    onKeyDown: (key: string) => (key === "Escape" && phase !== "idle" ? (cancel(), true) : false),
    onBlur: () => void (phase !== "idle" && cancel()),
    dispose: cancel,
  };
}

export function createNativeDragController(
  session: DragSession,
  host: NativeDragHost,
  initial: DragSourceConfig,
) {
  let cfg = initial;
  let panId = 0;
  let pendingId: number | null = null;
  let activeId: number | null = null;
  let activeDragId: number | null = null;
  let scrollLocked = false;
  let terminalId: number | null = null;
  let handleOrigin: { x: number; y: number } | null = null;
  const timer = makeTimer(host);

  const stopHold = () => {
    timer.stop();
    pendingId = null;
  };
  const releaseActive = () => {
    if (activeId === null) return;
    activeId = null;
    activeDragId = null;
    host.disarmOnUI();
    if (scrollLocked) {
      scrollLocked = false;
      host.setContentDragActive(false);
    }
  };
  const startHold = (sid: number, x: number, y: number) => {
    stopHold();
    pendingId = sid;
    timer.start(() => {
      if (pendingId !== sid || terminalId === sid || cfg.disabled) return;
      pendingId = null;
      activeId = sid;
      const id = session.activate({
        ...cfg,
        sourceId: cfg.id,
        pointer: { x, y },
        driverOwnsOverlay: true,
        onRevoke: () => {
          if (activeId === sid) releaseActive();
        },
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
    handleOrigin = null;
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
    handleOrigin = null;
    if (activeId !== null) finish(activeId, null);
  };

  return {
    isActive: () => activeId !== null,
    updateConfig: (next: DragSourceConfig) => {
      cfg = next;
      if (next.disabled && (pendingId !== null || activeId !== null)) dispose();
    },
    beginPanTouch: (sid: number, x: number, y: number) => {
      if (activeId !== null) return;
      stopHold();
      panId = sid;
      if (cfg.disabled) return;
      if (!cfg.handleOnly) startHold(sid, x, y);
      else if (handleOrigin) startHold(sid, handleOrigin.x, handleOrigin.y);
    },
    onHandleTouch: (kind: "start" | "move" | "end", x = 0, y = 0) => {
      if (kind === "start") {
        if (cfg.disabled || activeId !== null) return;
        handleOrigin = { x, y };
        if (panId > 0 && terminalId !== panId && pendingId !== panId) startHold(panId, x, y);
      } else if (
        kind === "end" ||
        (handleOrigin && Math.hypot(x - handleOrigin.x, y - handleOrigin.y) > NATIVE_HOLD_SLOP_PX)
      ) {
        handleOrigin = null;
        if (activeId === null) stopHold();
      }
    },
    failPendingOnScroll: (sid: number) => {
      if (pendingId === sid) {
        stopHold();
        handleOrigin = null;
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

export type WebPointerController = ReturnType<typeof createWebPointerController>;
export type NativeDragController = ReturnType<typeof createNativeDragController>;
