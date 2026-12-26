import { describe, expect, it } from "vitest";
import type { DragPayload } from "../../types";
import { createDragSession } from "../session";
import {
  createNativeDragController,
  createWebPointerController,
  NATIVE_HOLD_MS,
  WEB_MOUSE_THRESHOLD_PX,
  WEB_TOUCH_HOLD_MS,
  type TimerHandle,
} from "./controllers";

const PAYLOAD: DragPayload = { kind: "sortable-item", groupId: "g", itemId: "r1", index: 0 };

function fakeTimers() {
  let seq = 0;
  const map = new Map<TimerHandle, () => void>();
  return {
    setTimer: (cb: () => void) => (map.set(++seq, cb), seq),
    clearTimer: (id: TimerHandle) => void map.delete(id),
    fireAll: () => {
      const cbs = [...map.values()];
      map.clear();
      cbs.forEach((cb) => cb());
    },
    pending: () => map.size,
  };
}

describe("WebPointerController", () => {
  function setup(handleOnly = false, onDragEnd?: (r: { dropped: boolean }) => void) {
    const timers = fakeTimers();
    const session = createDragSession();
    let captures = 0;
    let suspensions = 0;
    let tracking = false;
    const ctrl = createWebPointerController(
      session,
      {
        ...timers,
        capturePointer: () => ((captures += 1), () => void (captures -= 1)),
        suspendSurfaces: () => ((suspensions += 1), () => void (suspensions -= 1)),
        bindTracking: (active) => void (tracking = active),
      },
      { id: "r1", payload: PAYLOAD, disabled: false, handleOnly, axis: "both", onDragEnd },
    );
    return { session, ctrl, timers, counts: () => [captures, suspensions, tracking] };
  }

  it("arms mouse drag after 6px threshold, captures/suspends, and cancels on Escape or blur", () => {
    const ends: boolean[] = [];
    const env = setup(false, ({ dropped }) => ends.push(dropped));
    const pt = (x: number, id = 1) => ({
      pointerId: id,
      pointerType: "mouse",
      button: 0,
      clientX: x,
      clientY: 10,
    });
    env.ctrl.onPointerDown(pt(10), false);
    env.ctrl.onPointerMove(pt(10 + WEB_MOUSE_THRESHOLD_PX - 1));
    expect([env.session.getStatus(), ...env.counts()]).toEqual(["idle", 0, 0, true]);
    env.ctrl.onPointerMove(pt(10 + WEB_MOUSE_THRESHOLD_PX));
    expect([env.session.getStatus(), ...env.counts()]).toEqual(["active", 1, 1, true]);
    expect(env.ctrl.onKeyDown("Escape")).toBe(true);
    expect([env.session.getStatus(), ...env.counts(), ends]).toEqual([
      "idle",
      0,
      0,
      false,
      [false],
    ]);
    env.ctrl.onPointerDown(pt(0, 2), false);
    env.ctrl.onPointerMove(pt(10, 2));
    env.ctrl.onBlur();
    expect([env.session.getStatus(), ...env.counts()]).toEqual(["idle", 0, 0, false]);
  });

  it("enforces 180ms touch hold with 6px slop, handleOnly gating, and unmount cleanup", () => {
    const env = setup(true);
    const t = (id: number, y: number) => ({
      pointerId: id,
      pointerType: "touch",
      button: 0,
      clientX: 0,
      clientY: y,
    });
    env.ctrl.onPointerDown(t(1, 0), false);
    expect(env.timers.pending()).toBe(0);
    env.ctrl.onPointerDown(t(2, 0), true);
    env.ctrl.onPointerMove(t(2, 10));
    expect(env.timers.pending()).toBe(0);
    env.ctrl.onPointerDown(t(3, 20), true);
    expect(WEB_TOUCH_HOLD_MS).toBe(180);
    env.timers.fireAll();
    expect(env.session.getStatus()).toBe("active");
    env.ctrl.dispose();
    expect([env.session.getStatus(), ...env.counts()]).toEqual(["idle", 0, 0, false]);
  });
});

describe("NativeDragController", () => {
  it("arms after 180ms hold with haptic + contentDrag lock, fails on scroll, and enforces session-ID cancel safety", () => {
    const timers = fakeTimers();
    const session = createDragSession();
    let haptics = 0;
    const locks: boolean[] = [];
    const armed: number[] = [];
    const ctrl = createNativeDragController(
      session,
      {
        ...timers,
        triggerHaptic: () => void (haptics += 1),
        setContentDragActive: (active) => locks.push(active),
        markArmedOnUI: (sid) => armed.push(sid),
      },
      { id: "r1", payload: PAYLOAD, disabled: false, handleOnly: true, axis: "vertical" },
    );
    ctrl.onHandleTouch("start", 10, 10);
    ctrl.beginPanTouch(1, 10, 10);
    ctrl.failPendingOnScroll(1);
    expect([timers.pending(), session.getStatus()]).toEqual([0, "idle"]);
    ctrl.beginPanTouch(2, 10, 10);
    ctrl.onHandleTouch("start", 10, 10);
    expect(NATIVE_HOLD_MS).toBe(180);
    timers.fireAll();
    expect([haptics, armed, locks, session.getStatus()]).toEqual([1, [2], [true], "active"]);
    ctrl.end(1, false, 10, 10);
    ctrl.finalize(1);
    expect(session.getStatus()).toBe("active");
    ctrl.finalize(2);
    ctrl.end(2, true, 10, 50);
    expect([session.getStatus(), locks]).toEqual(["idle", [true, false]]);
  });
});
