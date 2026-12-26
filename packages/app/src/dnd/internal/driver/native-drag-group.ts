import { createContext } from "react";
import type { SharedValue } from "react-native-reanimated";
import type { DragSession } from "../session";
import {
  makeTimer,
  NATIVE_HOLD_MS,
  NATIVE_HOLD_SLOP_PX,
  type DragSourceConfig,
  type NativeDragHost,
} from "./controllers";

export interface NativeGroupRowEntry {
  source: DragSourceConfig;
  session: DragSession;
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
    }
  | {
      status: "active";
      rowToken: number;
      sid: number;
      dragId: number;
      session: DragSession;
      scrollLocked: boolean;
    };

export function createNativeDragGroupController(
  host: NativeDragHost,
  initial?: { disabled?: boolean; autoClaimRowToken?: () => number | null },
) {
  let groupDisabled = initial?.disabled ?? false;
  let phase: GroupPhase = { status: "idle" };
  let unclaimedPan: { sid: number; x: number; y: number } | null = null;
  let lastPanSid = 0;
  let nextRowToken = 0;
  const rows = new Map<number, NativeGroupRowEntry>();
  const timer = makeTimer(host);

  const cancelPending = () => {
    timer.stop();
    if (phase.status === "pending" || phase.status === "waiting-pan") {
      phase = { status: "idle" };
    }
  };

  const releaseActive = () => {
    if (phase.status !== "active") return;
    const wasScrollLocked = phase.scrollLocked;
    phase = { status: "idle" };
    host.disarmOnUI();
    if (wasScrollLocked) {
      host.setContentDragActive(false);
    }
  };

  const startPending = (
    rowToken: number,
    sid: number,
    fromHandle: boolean,
    origin: { x: number; y: number },
    touchId: string | number | null,
    panX: number,
    panY: number,
  ) => {
    timer.stop();
    unclaimedPan = null;
    phase = { status: "pending", rowToken, sid, fromHandle, origin, touchId };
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
      const { source, session } = entry;
      let revoked = false;
      phase = { status: "active", rowToken, sid, dragId: -1, session, scrollLocked: false };
      const dragId = session.activate({
        ...source,
        sourceId: source.id,
        pointer: { x: panX, y: panY },
        driverOwnsOverlay: true,
        onRevoke: () => {
          revoked = true;
          if (phase.status === "active" && phase.sid === sid) {
            releaseActive();
          }
        },
      });
      if (
        !revoked &&
        phase.status === "active" &&
        phase.sid === sid &&
        session.getStatus() === "active"
      ) {
        phase = { status: "active", rowToken, sid, dragId, session, scrollLocked: true };
        host.triggerHaptic();
        host.setContentDragActive(true);
        host.markArmedOnUI(sid, panX, panY, source.axis);
      } else if (phase.status === "active" && phase.sid === sid) {
        releaseActive();
      }
    }, NATIVE_HOLD_MS);
  };

  const finishBySid = (sid: number, dropAt: { x: number; y: number } | null) => {
    if (unclaimedPan?.sid === sid) {
      unclaimedPan = null;
    }
    if (phase.status === "pending" && phase.sid === sid) {
      cancelPending();
      return;
    }
    if (phase.status === "active" && phase.sid === sid) {
      const { dragId, session } = phase;
      releaseActive();
      if (dragId >= 0) {
        if (dropAt) session.drop(dragId, dropAt);
        else session.cancel(dragId);
      }
    }
  };

  const cancelRow = (rowToken: number) => {
    if (
      (phase.status === "waiting-pan" || phase.status === "pending") &&
      phase.rowToken === rowToken
    ) {
      cancelPending();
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
      startPending(rowToken, pan.sid, fromHandle, origin, touchId, pan.x, pan.y);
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
    if (
      kind === "end" ||
      Math.hypot(x - phase.origin.x, y - phase.origin.y) > NATIVE_HOLD_SLOP_PX
    ) {
      cancelPending();
    }
    return true;
  };

  const dispose = () => {
    unclaimedPan = null;
    if (phase.status === "waiting-pan" || phase.status === "pending") {
      cancelPending();
    } else if (phase.status === "active") {
      finishBySid(phase.sid, null);
    }
  };

  return {
    isIdle: () => phase.status === "idle",
    allocateRowToken: () => ++nextRowToken,
    upsertRow: (rowToken: number, entry: NativeGroupRowEntry) => {
      rows.set(rowToken, entry);
      if (entry.source.disabled) {
        cancelRow(rowToken);
      }
    },
    unregisterRow: (rowToken: number) => {
      rows.delete(rowToken);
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
      if (phase.status === "active" || phase.status === "pending") return;
      if (phase.status === "waiting-pan") {
        const entry = rows.get(phase.rowToken);
        if (!entry || entry.source.disabled) {
          phase = { status: "idle" };
          unclaimedPan = { sid, x, y };
          return;
        }
        startPending(phase.rowToken, sid, phase.fromHandle, phase.origin, phase.touchId, x, y);
        return;
      }
      const autoToken = initial?.autoClaimRowToken?.() ?? null;
      if (autoToken !== null) {
        const entry = rows.get(autoToken);
        if (entry && !entry.source.disabled && !entry.source.handleOnly) {
          startPending(autoToken, sid, false, { x, y }, null, x, y);
          return;
        }
      }
      unclaimedPan = { sid, x, y };
    },
    failPendingOnScroll: (sid: number) => {
      if (unclaimedPan?.sid === sid) {
        unclaimedPan = null;
      }
      if (phase.status === "pending" && phase.sid === sid) {
        cancelPending();
      }
    },
    move: (sid: number, x: number, y: number) => {
      if (phase.status === "active" && phase.sid === sid && phase.dragId >= 0) {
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
) {
  let rowToken = 0;
  const group = createNativeDragGroupController(host, {
    disabled: initial.disabled,
    autoClaimRowToken: () => rowToken,
  });
  rowToken = group.allocateRowToken();
  group.upsertRow(rowToken, { source: initial, session });

  return {
    isIdle: group.isIdle,
    updateConfig: (next: DragSourceConfig) => {
      group.setDisabled(next.disabled);
      group.upsertRow(rowToken, { source: next, session });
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

export interface NativeDragGroupContextValue {
  controller: NativeDragGroupController;
  registerOverlay: (overlayX: SharedValue<number>, overlayY: SharedValue<number>) => void;
}

export const NativeDragGroupContext = createContext<NativeDragGroupContextValue | null>(null);
