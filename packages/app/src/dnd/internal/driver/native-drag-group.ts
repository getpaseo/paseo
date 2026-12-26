import { createContext } from "react";
import type { DragAxis } from "../../types";
import { constrainDragPoint, type DragSession } from "../session";
import {
  decideNativePanMove,
  exceedsNativeHoldSlop,
  makeTimer,
  NATIVE_HOLD_MS,
  type DragSourceConfig,
  type NativeDragHost,
  type SharedCell,
  type TimerHost,
} from "./controllers";

export type { SharedCell } from "./controllers";

export interface OverlayPair {
  x: SharedCell<number>;
  y: SharedCell<number>;
}

export interface NativePanTouchPoint {
  id: number;
  absoluteX: number;
  absoluteY: number;
}

export interface NativePanTouchEvent {
  changedTouches: NativePanTouchPoint[];
  numberOfTouches: number;
}

export interface NativePanWorkletState {
  inGesture: SharedCell<boolean>;
  primaryTouchId: SharedCell<number>;
  primaryX: SharedCell<number>;
  primaryY: SharedCell<number>;
  panSid: SharedCell<number>;
  armed: SharedCell<boolean>;
  armedSid: SharedCell<number>;
  armedAxis: SharedCell<DragAxis>;
  driveOverlayOnUI: SharedCell<boolean>;
  activated: SharedCell<boolean>;
  startX: SharedCell<number>;
  startY: SharedCell<number>;
}

export function createNativePanHost(options: {
  state: NativePanWorkletState;
  getOverlay: () => { x: SharedCell<number> | null; y: SharedCell<number> | null };
  triggerHaptic: () => void;
  setContentDragActive: (active: boolean) => void;
  setTimer?: TimerHost["setTimer"];
  clearTimer?: TimerHost["clearTimer"];
}): NativeDragHost {
  const { state, getOverlay, triggerHaptic, setContentDragActive, setTimer, clearTimer } = options;
  return {
    setTimer,
    clearTimer,
    triggerHaptic,
    setContentDragActive,
    canDriveOverlayOnUI: (x, y) => {
      const current = getOverlay();
      return Boolean(x && y && current.x === x && current.y === y);
    },
    markArmedOnUI: (sid, x, y, sourceAxis, driveOverlay) => {
      state.armedSid.value = sid;
      state.armedAxis.value = sourceAxis;
      state.driveOverlayOnUI.value = driveOverlay;
      state.startX.value = x;
      state.startY.value = y;
      if (driveOverlay) {
        const current = getOverlay();
        if (current.x && current.y) {
          current.x.value = x;
          current.y.value = y;
        }
      }
      state.armed.value = true;
    },
    disarmOnUI: () => {
      state.armed.value = false;
      state.driveOverlayOnUI.value = false;
      state.activated.value = false;
    },
  };
}

export function stepNativePanTouchesDown(
  state: NativePanWorkletState,
  event: NativePanTouchEvent,
): { sid: number; x: number; y: number } | null {
  "worklet";
  if (state.inGesture.value) return null;
  const t = event.changedTouches[0];
  if (!t) return null;
  state.inGesture.value = true;
  state.primaryTouchId.value = t.id;
  state.primaryX.value = t.absoluteX;
  state.primaryY.value = t.absoluteY;
  const sid = state.panSid.value + 1;
  state.panSid.value = sid;
  state.armed.value = false;
  state.driveOverlayOnUI.value = false;
  state.activated.value = false;
  state.startX.value = t.absoluteX;
  state.startY.value = t.absoluteY;
  return { sid, x: t.absoluteX, y: t.absoluteY };
}

export function stepNativePanTouchesMove(
  state: NativePanWorkletState,
  event: NativePanTouchEvent,
  hasSimultaneous: boolean,
): { action: "none" } | { action: "fail"; failPendingSid: number | null } | { action: "activate" } {
  "worklet";
  const t = event.changedTouches.find((touch) => touch.id === state.primaryTouchId.value);
  if (!t) return { action: "none" };
  state.primaryX.value = t.absoluteX;
  state.primaryY.value = t.absoluteY;
  if (state.activated.value) return { action: "none" };
  const sid = state.panSid.value;
  const isArmed = state.armed.value && state.armedSid.value === sid;
  const decision = decideNativePanMove({
    dx: t.absoluteX - state.startX.value,
    dy: t.absoluteY - state.startY.value,
    armed: isArmed,
    axis: state.armedAxis.value,
    hasSimultaneous,
  });
  if (decision === "fail") {
    if (isArmed) {
      state.armed.value = false;
      state.driveOverlayOnUI.value = false;
    }
    return { action: "fail", failPendingSid: isArmed ? null : sid };
  }
  if (decision === "activate") {
    state.activated.value = true;
    return { action: "activate" };
  }
  return { action: "none" };
}

export function stepNativePanTouchesUp(
  state: NativePanWorkletState,
  event: NativePanTouchEvent,
): "none" | "fail" | "end" {
  "worklet";
  const primary = event.changedTouches.find((touch) => touch.id === state.primaryTouchId.value);
  if (primary) {
    state.primaryX.value = primary.absoluteX;
    state.primaryY.value = primary.absoluteY;
  }
  if (!primary && event.numberOfTouches > 0) return "none";
  if (!state.activated.value) return "fail";
  return event.numberOfTouches > 0 ? "end" : "none";
}

export function stepNativePanTouchesCancelled(state: NativePanWorkletState): "none" | "fail" {
  "worklet";
  return state.activated.value ? "none" : "fail";
}

export function stepNativePanUpdate(
  state: NativePanWorkletState,
  overlayX: SharedCell<number> | null,
  overlayY: SharedCell<number> | null,
): { sid: number; x: number; y: number } | null {
  "worklet";
  const sid = state.panSid.value;
  if (!state.armed.value || state.armedSid.value !== sid) return null;
  const x = state.primaryX.value;
  const y = state.primaryY.value;
  if (state.driveOverlayOnUI.value && overlayX && overlayY) {
    const pt = constrainDragPoint(
      state.armedAxis.value,
      state.startX.value,
      state.startY.value,
      x,
      y,
    );
    overlayX.value = pt.x;
    overlayY.value = pt.y;
  }
  return { sid, x, y };
}

export function stepNativePanEnd(state: NativePanWorkletState): {
  sid: number;
  x: number;
  y: number;
} {
  "worklet";
  state.armed.value = false;
  state.driveOverlayOnUI.value = false;
  state.activated.value = false;
  return { sid: state.panSid.value, x: state.primaryX.value, y: state.primaryY.value };
}

export function stepNativePanFinalize(state: NativePanWorkletState): number {
  "worklet";
  state.inGesture.value = false;
  state.primaryTouchId.value = -1;
  state.armed.value = false;
  state.driveOverlayOnUI.value = false;
  state.activated.value = false;
  return state.panSid.value;
}

export interface NativeGroupRowEntry {
  source: DragSourceConfig;
  session: DragSession;
  overlayX?: SharedCell<number>;
  overlayY?: SharedCell<number>;
}

type GroupPhase =
  | { status: "idle" }
  | {
      status: "waiting-pan";
      rowToken: number;
      fromHandle: boolean;
      origin: { x: number; y: number };
      touchId: string | number | null;
    }
  | {
      status: "pending";
      rowToken: number;
      sid: number;
      fromHandle: boolean;
      origin: { x: number; y: number };
      touchId: string | number | null;
      claimedFromUnclaimed: boolean;
    }
  | {
      status: "activating";
      rowToken: number;
      sid: number;
    }
  | {
      status: "active";
      rowToken: number;
      sid: number;
      dragId: number;
      session: DragSession;
    };

export function createNativeDragGroupController(
  host: NativeDragHost,
  initial?: {
    disabled?: boolean;
    autoClaimRowToken?: () => number | null;
    onOverlayChange?: (overlay: OverlayPair | null) => void;
  },
) {
  let groupDisabled = initial?.disabled ?? false;
  let phase: GroupPhase = { status: "idle" };
  let unclaimedPan: { sid: number; x: number; y: number } | null = null;
  let selectedOverlay: OverlayPair | null = null;
  let lastPanSid = 0;
  let nextRowToken = 0;
  const rows = new Map<number, NativeGroupRowEntry>();
  const timer = makeTimer(host);

  const syncSelectedOverlay = () => {
    let next: OverlayPair | null = null;
    for (const entry of rows.values()) {
      if (!entry.overlayX || !entry.overlayY) continue;
      if (
        selectedOverlay &&
        entry.overlayX === selectedOverlay.x &&
        entry.overlayY === selectedOverlay.y
      ) {
        return;
      }
      next ??= { x: entry.overlayX, y: entry.overlayY };
    }
    if (next?.x === selectedOverlay?.x && next?.y === selectedOverlay?.y) return;
    selectedOverlay = next;
    initial?.onOverlayChange?.(next);
  };

  const cancelPending = () => {
    timer.stop();
    if (phase.status === "pending" || phase.status === "waiting-pan") {
      phase = { status: "idle" };
    }
  };

  const releasePendingBySid = (sid: number) => {
    if (phase.status !== "pending" || phase.sid !== sid) return;
    timer.stop();
    if (phase.claimedFromUnclaimed) {
      phase = {
        status: "waiting-pan",
        rowToken: phase.rowToken,
        fromHandle: phase.fromHandle,
        origin: phase.origin,
        touchId: phase.touchId,
      };
    } else {
      phase = { status: "idle" };
    }
  };

  const releaseActive = () => {
    if (phase.status !== "active") return;
    phase = { status: "idle" };
    host.disarmOnUI();
    host.setContentDragActive(false);
  };

  const startPending = (
    rowToken: number,
    sid: number,
    fromHandle: boolean,
    origin: { x: number; y: number },
    touchId: string | number | null,
    panX: number,
    panY: number,
    claimedFromUnclaimed: boolean,
  ) => {
    timer.stop();
    unclaimedPan = null;
    phase = { status: "pending", rowToken, sid, fromHandle, origin, touchId, claimedFromUnclaimed };
    timer.start(() => {
      if (phase.status !== "pending" || phase.sid !== sid || phase.rowToken !== rowToken) return;
      if (groupDisabled) {
        cancelPending();
        return;
      }
      const entry = rows.get(rowToken);
      if (!entry || entry.source.disabled) {
        cancelPending();
        return;
      }
      const { source, session, overlayX, overlayY } = entry;
      const driverOwnsOverlay = host.canDriveOverlayOnUI(overlayX, overlayY);
      phase = { status: "activating", rowToken, sid };
      const dragId = session.activate({
        ...source,
        sourceId: source.id,
        pointer: { x: panX, y: panY },
        driverOwnsOverlay,
        onRevoke: () => {
          if (phase.status === "activating" && phase.sid === sid) {
            phase = { status: "idle" };
          } else if (phase.status === "active" && phase.sid === sid) {
            releaseActive();
          }
        },
      });
      if (phase.status === "activating" && phase.sid === sid && session.getStatus() === "active") {
        phase = { status: "active", rowToken, sid, dragId, session };
        host.triggerHaptic();
        host.setContentDragActive(true);
        host.markArmedOnUI(sid, panX, panY, source.axis, driverOwnsOverlay);
      } else if (phase.status === "activating" && phase.sid === sid) {
        phase = { status: "idle" };
      }
    }, NATIVE_HOLD_MS);
  };

  const finishBySid = (sid: number, dropAt: { x: number; y: number } | null) => {
    if (unclaimedPan?.sid === sid) {
      unclaimedPan = null;
    }
    if (phase.status === "pending" && phase.sid === sid) {
      releasePendingBySid(sid);
      return;
    }
    if (phase.status === "activating" && phase.sid === sid) {
      phase = { status: "idle" };
      return;
    }
    if (phase.status === "active" && phase.sid === sid) {
      const { dragId, session } = phase;
      releaseActive();
      if (dropAt) session.drop(dragId, dropAt);
      else session.cancel(dragId);
    }
  };

  const cancelRow = (rowToken: number) => {
    if (
      (phase.status === "waiting-pan" || phase.status === "pending") &&
      phase.rowToken === rowToken
    ) {
      cancelPending();
    } else if (phase.status === "activating" && phase.rowToken === rowToken) {
      phase = { status: "idle" };
    } else if (phase.status === "active" && phase.rowToken === rowToken) {
      finishBySid(phase.sid, null);
    }
  };

  const startRowTouch = (
    rowToken: number,
    fromHandle: boolean,
    x: number,
    y: number,
    touchCount: number,
    touchId: string | number | null,
  ): boolean => {
    if (groupDisabled || touchCount > 1 || phase.status !== "idle") return false;
    const entry = rows.get(rowToken);
    if (!entry || entry.source.disabled) return false;
    if (entry.source.handleOnly && !fromHandle) return false;
    const origin = { x, y };
    if (unclaimedPan) {
      const pan = unclaimedPan;
      unclaimedPan = null;
      startPending(rowToken, pan.sid, fromHandle, origin, touchId, pan.x, pan.y, true);
    } else {
      phase = { status: "waiting-pan", rowToken, fromHandle, origin, touchId };
    }
    return true;
  };

  const updateRowTouch = (
    rowToken: number,
    kind: "move" | "end",
    fromHandle: boolean,
    x: number,
    y: number,
    touchId: string | number | null,
  ): boolean => {
    if (phase.status !== "waiting-pan" && phase.status !== "pending") return false;
    if (phase.rowToken !== rowToken || phase.fromHandle !== fromHandle) return false;
    if (phase.touchId !== null && touchId !== null && phase.touchId !== touchId) return false;
    if (kind === "end" || exceedsNativeHoldSlop(x - phase.origin.x, y - phase.origin.y)) {
      cancelPending();
    }
    return true;
  };

  const dispose = () => {
    unclaimedPan = null;
    if (phase.status === "waiting-pan" || phase.status === "pending") {
      cancelPending();
    } else if (phase.status === "activating") {
      phase = { status: "idle" };
    } else if (phase.status === "active") {
      finishBySid(phase.sid, null);
    }
  };

  return {
    isIdle: () => phase.status === "idle",
    allocateRowToken: () => ++nextRowToken,
    upsertRow: (rowToken: number, entry: NativeGroupRowEntry) => {
      rows.set(rowToken, entry);
      syncSelectedOverlay();
      if (entry.source.disabled) {
        cancelRow(rowToken);
      }
    },
    unregisterRow: (rowToken: number) => {
      rows.delete(rowToken);
      syncSelectedOverlay();
      cancelRow(rowToken);
    },
    setDisabled: (disabled: boolean) => {
      groupDisabled = disabled;
      if (disabled) dispose();
    },
    onRowTouch: (
      rowToken: number,
      kind: "start" | "move" | "end",
      fromHandle: boolean,
      x = 0,
      y = 0,
      touchCount = 1,
      touchId: string | number | null = null,
    ): boolean =>
      kind === "start"
        ? startRowTouch(rowToken, fromHandle, x, y, touchCount, touchId)
        : updateRowTouch(rowToken, kind, fromHandle, x, y, touchId),
    beginPanTouch: (sid: number, x: number, y: number) => {
      if (sid <= lastPanSid) return;
      lastPanSid = sid;
      if (groupDisabled) {
        unclaimedPan = null;
        return;
      }
      if (
        phase.status === "active" ||
        phase.status === "activating" ||
        phase.status === "pending"
      ) {
        return;
      }
      if (phase.status === "waiting-pan") {
        const entry = rows.get(phase.rowToken);
        if (!entry || entry.source.disabled) {
          phase = { status: "idle" };
          unclaimedPan = { sid, x, y };
          return;
        }
        startPending(
          phase.rowToken,
          sid,
          phase.fromHandle,
          phase.origin,
          phase.touchId,
          x,
          y,
          false,
        );
        return;
      }
      const autoToken = initial?.autoClaimRowToken?.() ?? null;
      if (autoToken !== null) {
        const entry = rows.get(autoToken);
        if (entry && !entry.source.disabled && !entry.source.handleOnly) {
          startPending(autoToken, sid, false, { x, y }, null, x, y, false);
          return;
        }
      }
      unclaimedPan = { sid, x, y };
    },
    failPendingOnScroll: (sid: number) => {
      if (unclaimedPan?.sid === sid) {
        unclaimedPan = null;
      }
      releasePendingBySid(sid);
    },
    move: (sid: number, x: number, y: number) => {
      if (phase.status === "active" && phase.sid === sid) {
        phase.session.move(phase.dragId, x, y);
      }
    },
    end: (sid: number, ok: boolean, x: number, y: number) => finishBySid(sid, ok ? { x, y } : null),
    finalize: (sid: number) => finishBySid(sid, null),
    dispose,
  };
}

export type NativeDragGroupController = ReturnType<typeof createNativeDragGroupController>;

export function createNativeDragController(
  session: DragSession,
  host: NativeDragHost,
  initial: DragSourceConfig,
  overlay?: { x?: SharedCell<number>; y?: SharedCell<number> },
) {
  let rowToken = 0;
  const group = createNativeDragGroupController(host, {
    disabled: initial.disabled,
    autoClaimRowToken: () => rowToken,
  });
  rowToken = group.allocateRowToken();
  group.upsertRow(rowToken, {
    source: initial,
    session,
    overlayX: overlay?.x,
    overlayY: overlay?.y,
  });

  return {
    isIdle: group.isIdle,
    updateConfig: (next: DragSourceConfig) => {
      group.setDisabled(next.disabled);
      group.upsertRow(rowToken, {
        source: next,
        session,
        overlayX: overlay?.x,
        overlayY: overlay?.y,
      });
    },
    beginPanTouch: group.beginPanTouch,
    onHandleTouch: (
      kind: "start" | "move" | "end",
      x = 0,
      y = 0,
      touchCount = 1,
      touchId: string | number | null = null,
    ) => group.onRowTouch(rowToken, kind, true, x, y, touchCount, touchId),
    failPendingOnScroll: group.failPendingOnScroll,
    move: group.move,
    end: group.end,
    finalize: group.finalize,
    dispose: group.dispose,
  };
}

export type NativeDragController = ReturnType<typeof createNativeDragController>;

export const NativeDragGroupContext = createContext<NativeDragGroupController | null>(null);
