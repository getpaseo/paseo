import { describe, expect, it } from "vitest";
import type { DragPayload } from "../../types";
import { createDragSession, type ActiveDragEvent } from "../session";
import {
  createNativeDragController,
  createWebPointerController,
  type TimerHandle,
} from "./controllers";
import { createNativeDragGroupController } from "./native-drag-group";

const ITEM_1: DragPayload = { kind: "sortable-item", groupId: "g", itemId: "r1", index: 0 };
const ITEM_2: DragPayload = { kind: "sortable-item", groupId: "g", itemId: "r2", index: 1 };

function fakeClockTimers() {
  let now = 0;
  let seq = 0;
  const map = new Map<TimerHandle, { due: number; cb: () => void }>();
  return {
    setTimer: (cb: () => void, ms: number) => (map.set(++seq, { due: now + ms, cb }), seq),
    clearTimer: (id: TimerHandle) => void map.delete(id),
    advance: (ms: number) => {
      now += ms;
      for (const [id, entry] of Array.from(map.entries())) {
        if (entry.due <= now) {
          map.delete(id);
          entry.cb();
        }
      }
    },
    pending: () => map.size,
  };
}

describe("WebPointerController", () => {
  function setup(
    session = createDragSession(),
    payload: DragPayload = ITEM_1,
    handleOnly = false,
    onDragEnd?: (r: { dropped: boolean }) => void,
  ) {
    const timers = fakeClockTimers();
    let captures = 0;
    let suspensions = 0;
    let tracking = false;
    const id = payload.kind === "sortable-item" ? payload.itemId : "x";
    const ctrl = createWebPointerController(
      session,
      {
        ...timers,
        capturePointer: () => ((captures += 1), () => void (captures -= 1)),
        suspendSurfaces: () => ((suspensions += 1), () => void (suspensions -= 1)),
        bindTracking: (active) => void (tracking = active),
      },
      { id, payload, disabled: false, handleOnly, axis: "both", onDragEnd },
    );
    return { session, ctrl, timers, counts: () => [captures, suspensions, tracking] };
  }

  it("arms mouse drag at 6px (not 5px), captures/suspends, cancels on Escape/blur, and isolates competing sources", () => {
    const ends: boolean[] = [];
    const session = createDragSession();
    const dropped: string[] = [];
    session.registerTarget({
      id: "zone",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 200, height: 200 }),
      match: (p) =>
        p.kind === "sortable-item" ? { onDrop: () => void dropped.push(p.itemId) } : null,
    });
    const env1 = setup(session, ITEM_1, false, ({ dropped: d }) => ends.push(d));
    const env2 = setup(session, ITEM_2, false);
    const pt = (x: number, y = 10, id = 1) => ({
      pointerId: id,
      pointerType: "mouse",
      button: 0,
      clientX: x,
      clientY: y,
    });
    env1.ctrl.onPointerDown(pt(10), false);
    env1.ctrl.onPointerMove(pt(15));
    expect([session.getStatus(), ...env1.counts()]).toEqual(["idle", 0, 0, true]);
    env1.ctrl.onPointerMove(pt(16));
    expect([session.getStatus(), ...env1.counts()]).toEqual(["active", 1, 1, true]);
    env2.ctrl.onPointerDown(pt(10, 50, 2), false);
    env2.ctrl.onPointerMove(pt(16, 50, 2));
    expect([session.isDraggingSource("r2"), ...env1.counts(), ...env2.counts()]).toEqual([
      true,
      0,
      0,
      false,
      1,
      1,
      true,
    ]);
    env1.ctrl.onPointerUp(pt(20, 70, 1));
    expect([session.getStatus(), dropped]).toEqual(["active", []]);
    env2.ctrl.onPointerUp(pt(20, 70, 2));
    expect([session.getStatus(), dropped, ends]).toEqual(["idle", ["r2"], [false]]);
    env1.ctrl.onPointerDown(pt(0, 10, 3), false);
    env1.ctrl.onPointerMove(pt(6, 10, 3));
    expect([env1.ctrl.onKeyDown("Escape"), session.getStatus(), ...env1.counts(), ends]).toEqual([
      true,
      "idle",
      0,
      0,
      false,
      [false, false],
    ]);
    env1.ctrl.onPointerDown(pt(0, 10, 4), false);
    env1.ctrl.onPointerMove(pt(6, 10, 4));
    env1.ctrl.onBlur();
    expect([session.getStatus(), ...env1.counts()]).toEqual(["idle", 0, 0, false]);
  });

  it("enforces exact 180ms touch hold (not 179ms) with 6px slop, handleOnly gating, and unmount cleanup", () => {
    const env = setup(createDragSession(), ITEM_1, true);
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
    env.ctrl.onPointerMove(t(2, 7));
    expect(env.timers.pending()).toBe(0);
    env.ctrl.onPointerDown(t(3, 20), true);
    env.timers.advance(179);
    expect(env.session.getStatus()).toBe("idle");
    env.timers.advance(1);
    expect(env.session.getStatus()).toBe("active");
    env.ctrl.dispose();
    expect([env.session.getStatus(), ...env.counts()]).toEqual(["idle", 0, 0, false]);
  });
});

describe("NativeDragController", () => {
  it("arms at 180ms (not 179ms), avoids dual overlay writes, ignores extra touches, and keeps scroll lock across handoff", () => {
    const timers = fakeClockTimers();
    const overlayWrites: Array<[number, number]> = [];
    const session = createDragSession({
      onOverlayPointerMove: (x, y) => overlayWrites.push([x, y]),
    });
    let haptics = 0;
    let disarms1 = 0;
    let scrollLocked = false;
    const locks: boolean[] = [];
    const armed: number[] = [];
    const mkCtrl = (id: string, payload: DragPayload, handleOnly: boolean, onDisarm = () => {}) =>
      createNativeDragController(
        session,
        {
          ...timers,
          triggerHaptic: () => void (haptics += 1),
          setContentDragActive: (active) => {
            scrollLocked = active;
            locks.push(active);
          },
          markArmedOnUI: (sid: number) => void armed.push(sid),
          disarmOnUI: onDisarm,
        },
        { id, payload, disabled: false, handleOnly, axis: "vertical" },
      );
    const ctrl = mkCtrl("r1", ITEM_1, true, () => void (disarms1 += 1));
    const ctrl2 = mkCtrl("r2", ITEM_2, false);
    ctrl.onHandleTouch("start", 10, 10);
    ctrl.beginPanTouch(1, 10, 10);
    ctrl.failPendingOnScroll(1);
    expect([timers.pending(), session.getStatus()]).toEqual([0, "idle"]);
    ctrl.beginPanTouch(2, 10, 10);
    ctrl.onHandleTouch("start", 10, 10);
    timers.advance(179);
    expect(session.getStatus()).toBe("idle");
    timers.advance(1);
    expect([haptics, armed, locks, session.getStatus(), overlayWrites]).toEqual([
      1,
      [2],
      [true],
      "active",
      [],
    ]);
    ctrl.beginPanTouch(3, 40, 40);
    ctrl.move(2, 10, 35);
    expect(overlayWrites).toEqual([]);
    ctrl.end(1, false, 10, 10);
    ctrl.finalize(1);
    expect(session.getStatus()).toBe("active");
    ctrl2.beginPanTouch(1, 20, 20);
    timers.advance(180);
    expect([session.isDraggingSource("r2"), scrollLocked, disarms1, locks]).toEqual([
      true,
      true,
      1,
      [true, false, true],
    ]);
    ctrl.finalize(2);
    expect([session.isDraggingSource("r2"), scrollLocked]).toEqual([true, true]);
    ctrl2.end(1, true, 20, 60);
    expect([session.getStatus(), scrollLocked]).toEqual(["idle", false]);
  });

  it("arbitrates grouped list rows through one pan controller via shared lifecycle and emits active events", () => {
    const timers = fakeClockTimers();
    const session = createDragSession();
    const events: ActiveDragEvent[] = [];
    session.subscribeActiveEvents((e) => events.push(e));
    let haptics = 0;
    let scrollLocked = false;
    const group = createNativeDragGroupController(session, {
      ...timers,
      triggerHaptic: () => void (haptics += 1),
      setContentDragActive: (active) => void (scrollLocked = active),
      markArmedOnUI: () => {},
      disarmOnUI: () => {},
    });
    const mkRow = (itemId: string, index: number) => ({
      id: `sortable:list:${itemId}`,
      payload: { kind: "sortable-item", groupId: "g", itemId, index } satisfies DragPayload,
      disabled: false,
      handleOnly: true,
      axis: "vertical" as const,
    });
    const rowA = mkRow("a", 0);
    const rowB = mkRow("b", 1);

    group.onSourceTouch(rowA, false, "start", 20, 20);
    group.beginPanTouch(1, 20, 20);
    timers.advance(200);
    expect([session.getStatus(), scrollLocked, haptics]).toEqual(["idle", false, 0]);

    const updatedRowA = {
      ...rowA,
      payload: { kind: "sortable-item", groupId: "g", itemId: "a", index: 1 } satisfies DragPayload,
    };
    group.onSourceTouch(rowA, true, "start", 20, 20);
    group.beginPanTouch(2, 20, 20);
    timers.advance(100);
    // Owner updates row A's index during the 180ms hold before activation
    group.updateSourceConfig(updatedRowA);
    timers.advance(79);
    expect(session.getStatus()).toBe("idle");
    timers.advance(1);
    expect([session.isDraggingSource(rowA.id), scrollLocked, haptics]).toEqual([true, true, 1]);
    group.move(2, 20, 110);
    group.end(2, true, 20, 110);
    expect([session.getStatus(), scrollLocked]).toEqual(["idle", false]);
    expect(events[0]?.payload).toEqual(updatedRowA.payload);

    group.beginPanTouch(3, 20, 80);
    group.onSourceTouch(rowB, true, "start", 20, 80);
    timers.advance(180);
    expect([session.isDraggingSource(rowB.id), scrollLocked]).toEqual([true, true]);
    group.finalize(3);
    expect([session.getStatus(), scrollLocked]).toEqual(["idle", false]);
    expect(events.map((e) => `${e.type}:${e.sourceId}`)).toEqual([
      `move:${rowA.id}`,
      `drop:${rowA.id}`,
      `cancel:${rowB.id}`,
    ]);
  });
});
