import type { ReactNode, RefObject } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import type { SharedValue } from "react-native-reanimated";
import type { TouchHold, TouchHolds } from "@/components/ui/touch-hold";
import type { DragAxis, DragHandleProps } from "../../types";
import type { ActivateDragInput, DragSession } from "../session";

export interface DragHandleKeyEvent {
  key: string;
  preventDefault: () => void;
}

export interface DragHandleKeyboardBinding {
  onKeyDown: (event: DragHandleKeyEvent) => boolean;
  onBlur?: () => void;
  focusable?: boolean;
  isLifted?: () => boolean;
  isActive?: boolean;
}

export type PointerDragHandleProps = DragHandleProps & {
  keyboard?: DragHandleKeyboardBinding | null;
};

export const WEB_MOUSE_THRESHOLD_PX = 6;
export const WEB_TOUCH_HOLD_MS = 180;
export const WEB_TOUCH_SLOP_PX = 6;
export const NATIVE_HOLD_MS = 180;
export const NATIVE_HOLD_SLOP_PX = 4;
export const HORIZONTAL_CANCEL_SLOP_PX = 10;
export const VERTICAL_SIMULTANEOUS_ACTIVATION_PX = 6;
// A held item without a dedicated handle may also own a long-press menu, so the hold only makes it
// ready and the finger has to move to drag it. The move is longer once the menu is open.
export const HELD_ITEM_DRAG_PX = 10;
export const HELD_ITEM_DRAG_FROM_MENU_PX = 30;
export type TimerHandle = ReturnType<typeof setTimeout> | number;
export type NativePanMoveDecision = "wait" | "fail" | "activate";

export interface DragSourceConfig extends Omit<
  ActivateDragInput,
  "sourceId" | "pointer" | "driverOwnsOverlay" | "onRevoke"
> {
  id: string;
  disabled: boolean;
  handleOnly: boolean;
  /** Shared with the item's menu. Absent when no menu or draggable around it holds the body. */
  touchHolds?: TouchHolds | null;
  axis: DragAxis;
}
export interface PointerDriverHostProps {
  source: DragSourceConfig;
  keyboard?: DragHandleKeyboardBinding | null;
  isDragging: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  preserveActiveOnUnmount?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  session: DragSession;
  overlayX: SharedValue<number>;
  overlayY: SharedValue<number>;
  children: ReactNode;
}
export interface PointerDragGroupProps {
  axis: DragAxis;
  disabled?: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  retainedGestureHost?: boolean;
  gestureHostPresented?: boolean;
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
export interface TimerHost {
  setTimer?: (cb: () => void, ms: number) => TimerHandle;
  clearTimer?: (id: TimerHandle) => void;
}
export interface WebPointerHost extends TimerHost {
  capturePointer: (pointerId: number) => () => void;
  suspendSurfaces: () => () => void;
  /** Keeps the browser from scrolling or opening its own menu on the item while a touch holds it. */
  claimTouch: () => () => void;
  bindTracking: (active: boolean) => void;
}
export interface SharedCell<T> {
  value: T;
}
export interface OverlayPair {
  x: SharedCell<number>;
  y: SharedCell<number>;
}
export interface NativeDragHost extends TimerHost {
  triggerHaptic: () => void;
  /** Stops the scroll view around the item. Returns the release for this lock only. */
  lockScroll: () => () => void;
  canDriveOverlayOnUI: (overlay: OverlayPair | null) => boolean;
  seedOverlayOnUI: (x: number, y: number) => void;
  setActivationDistanceOnUI: (px: number) => void;
  markArmedOnUI: (
    sessionId: number,
    startX: number,
    startY: number,
    axis: DragAxis,
    driveOverlay: boolean,
  ) => void;
  disarmOnUI: () => void;
}

export function exceedsNativeHoldSlop(dx: number, dy: number): boolean {
  "worklet";
  return Math.hypot(dx, dy) > NATIVE_HOLD_SLOP_PX;
}

export function decideNativePanMove(input: {
  dx: number;
  dy: number;
  armed: boolean;
  activationDistance: number;
  axis: DragAxis;
  hasSimultaneous: boolean;
}): NativePanMoveDecision {
  "worklet";
  const { dx, dy, armed, activationDistance, axis, hasSimultaneous } = input;
  if (!armed) {
    return exceedsNativeHoldSlop(dx, dy) ? "fail" : "wait";
  }
  if (Math.hypot(dx, dy) < activationDistance) return "wait";
  if (hasSimultaneous && axis === "vertical") {
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    if (absDx > HORIZONTAL_CANCEL_SLOP_PX && absDx > absDy) return "fail";
    if (absDy >= VERTICAL_SIMULTANEOUS_ACTIVATION_PX && absDy > absDx) return "activate";
    return "wait";
  }
  return "activate";
}

export function makeTimer(h: TimerHost) {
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
  let phase: "idle" | "pending" | "ready" | "active" = "idle";
  let pid: number | null = null;
  let dragId: number | null = null;
  let ptype = "mouse";
  let start = { x: 0, y: 0 };
  let last = start;
  let hold: TouchHold | null = null;
  let heldDragDistance = HELD_ITEM_DRAG_PX;
  const timer = makeTimer(host);
  const cleanups: Array<() => void> = [];

  const reset = () => {
    timer.stop();
    cleanups.splice(0).forEach((fn) => fn());
    if (phase !== "idle") host.bindTracking(false);
    hold?.end();
    hold = null;
    pid = null;
    dragId = null;
    phase = "idle";
  };
  const cancel = () => {
    const ownedDragId = dragId;
    reset();
    if (ownedDragId !== null) session.cancel(ownedDragId);
  };
  const lift = (x: number, y: number) => {
    if ((phase !== "pending" && phase !== "ready") || pid === null) return;
    timer.stop();
    phase = "active";
    hold?.startDrag();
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
  const holdItem = () => {
    phase = "ready";
    start = last;
    heldDragDistance = HELD_ITEM_DRAG_PX;
    cleanups.push(host.claimTouch());
    hold =
      cfg.touchHolds?.begin(() => {
        heldDragDistance = HELD_ITEM_DRAG_FROM_MENU_PX;
      }) ?? null;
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
          if (phase !== "pending" || pid !== downId) return;
          if (cfg.handleOnly) lift(last.x, last.y);
          else holdItem();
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
      if (phase === "ready") {
        if (d < heldDragDistance) return;
        // The item lifts from where it was held: an axis lock keeps the other coordinate of that
        // point, and the finger may already be outside the list.
        lift(start.x, start.y);
        if (dragId !== null) session.move(dragId, s.clientX, s.clientY);
        return;
      }
      if (ptype === "touch") {
        if (d > WEB_TOUCH_SLOP_PX) reset();
      } else if (d >= WEB_MOUSE_THRESHOLD_PX) lift(s.clientX, s.clientY);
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
    dispose: (options?: { preserveActive?: boolean }) => {
      if (options?.preserveActive && phase === "active") return;
      cancel();
    },
  };
}

export type WebPointerController = ReturnType<typeof createWebPointerController>;
