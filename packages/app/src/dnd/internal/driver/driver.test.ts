import { describe, expect, it } from "vitest";
import { createTouchHolds } from "@/components/ui/touch-hold";
import type { DragAxis, DragPayload } from "../../types";
import { createDragSession, type DragSession } from "../session";
import {
  createWebPointerController,
  decideNativePanMove,
  type NativePanMoveDecision,
  type TimerHandle,
} from "./controllers";
import {
  createNativeDragController,
  createNativeDragGroupController,
  createNativePanHost,
  stepNativePanEnd,
  stepNativePanFinalize,
  stepNativePanTouchesCancelled,
  stepNativePanTouchesDown,
  stepNativePanTouchesMove,
  stepNativePanTouchesUp,
  stepNativePanUpdate,
  type NativePanWorkletState,
  type OverlayPair,
  type SharedCell,
} from "./native-drag-group";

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

/** A scroll view around the dragged items. It scrolls again once every lock is released. */
function fakeScroll() {
  const locks = new Set<symbol>();
  let taken = 0;
  return {
    lock: () => {
      const lock = Symbol("scroll lock");
      locks.add(lock);
      taken += 1;
      return () => void locks.delete(lock);
    },
    isLocked: () => locks.size > 0,
    locksTaken: () => taken,
  };
}

describe("WebPointerController", () => {
  function setup({
    session = createDragSession(),
    payload = ITEM_1,
    handleOnly = false,
    onDragEnd,
    axis = "both",
  }: {
    session?: DragSession;
    payload?: DragPayload;
    handleOnly?: boolean;
    onDragEnd?: (r: { dropped: boolean }) => void;
    axis?: DragAxis;
  } = {}) {
    const timers = fakeClockTimers();
    let captures = 0;
    let suspensions = 0;
    let tracking = false;
    let touchClaims = 0;
    const closed: string[] = [];
    const touchHolds = createTouchHolds();
    const id = payload.kind === "sortable-item" ? payload.itemId : "x";
    const ctrl = createWebPointerController(
      session,
      {
        ...timers,
        capturePointer: () => ((captures += 1), () => void (captures -= 1)),
        suspendSurfaces: () => ((suspensions += 1), () => void (suspensions -= 1)),
        claimTouch: () => ((touchClaims += 1), () => void (touchClaims -= 1)),
        bindTracking: (active) => void (tracking = active),
      },
      { id, payload, disabled: false, handleOnly, touchHolds, axis, onDragEnd },
    );
    return {
      session,
      ctrl,
      timers,
      counts: () => [captures, suspensions, tracking],
      closed,
      openMenu: () => touchHolds.openMenu(() => void closed.push("menu")),
      touchClaims: () => touchClaims,
    };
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
    const env1 = setup({ session, onDragEnd: ({ dropped: d }) => ends.push(d) });
    const env2 = setup({ session, payload: ITEM_2 });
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
    const env = setup({ handleOnly: true });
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

  describe("touch on an item body", () => {
    const touch = (x: number, y = 0) => ({
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: x,
      clientY: y,
    });

    it("opens the menu on a still or trembling hold and never lifts the item", () => {
      const env = setup();
      env.ctrl.onPointerDown(touch(100), false);
      env.timers.advance(180);
      expect([env.session.getStatus(), ...env.counts()]).toEqual(["idle", 0, 0, true]);
      env.ctrl.onPointerMove(touch(102, 1));
      expect(env.openMenu()).toBe(true);
      env.ctrl.onPointerMove(touch(101, 2));
      env.ctrl.onPointerUp(touch(101, 2));
      expect([env.session.getStatus(), env.closed, env.timers.pending(), ...env.counts()]).toEqual([
        "idle",
        [],
        0,
        0,
        0,
        false,
      ]);
    });

    it("leaves a swipe before the hold to the browser", () => {
      const env = setup();
      env.ctrl.onPointerDown(touch(100), false);
      env.timers.advance(100);
      env.ctrl.onPointerMove(touch(107));
      env.timers.advance(500);
      env.ctrl.onPointerMove(touch(160));
      expect([env.session.getStatus(), env.touchClaims(), ...env.counts()]).toEqual([
        "idle",
        0,
        0,
        0,
        false,
      ]);
    });

    it("drags after a 10px move from the hold and refuses a late menu", () => {
      const env = setup();
      env.ctrl.onPointerDown(touch(100), false);
      env.timers.advance(180);
      expect(env.touchClaims()).toBe(1);
      env.ctrl.onPointerMove(touch(109));
      expect(env.session.getStatus()).toBe("idle");
      env.ctrl.onPointerMove(touch(110));
      expect([env.session.getStatus(), ...env.counts()]).toEqual(["active", 1, 1, true]);
      expect(env.openMenu()).toBe(false);
      env.ctrl.onPointerUp(touch(140));
      expect([env.session.getStatus(), env.touchClaims(), ...env.counts()]).toEqual([
        "idle",
        0,
        0,
        0,
        false,
      ]);
      expect(env.openMenu()).toBe(true);
    });

    it("locks a horizontal drag to where the item was held when the finger slants off the strip", () => {
      const session = createDragSession();
      const drops: Array<{ x: number; y: number }> = [];
      session.registerTarget({
        id: "strip",
        disabled: false,
        priority: 0,
        depth: 0,
        scrollContainerIds: [],
        measure: (cb) => cb({ x: 0, y: 0, width: 400, height: 36 }),
        match: () => ({ onDrop: ({ pointer }) => void drops.push({ x: pointer.x, y: pointer.y }) }),
      });
      const env = setup({ session, axis: "horizontal" });
      env.ctrl.onPointerDown(touch(100, 18), false);
      env.timers.advance(180);
      env.ctrl.onPointerMove(touch(140, 60));
      env.ctrl.onPointerUp(touch(200, 60));
      expect(drops).toEqual([{ x: 200, y: 18 }]);
    });

    it("closes an open menu and drags after a 30px move", () => {
      const env = setup();
      env.ctrl.onPointerDown(touch(100), false);
      env.timers.advance(180);
      env.openMenu();
      env.ctrl.onPointerMove(touch(129));
      expect([env.session.getStatus(), env.closed]).toEqual(["idle", []]);
      env.ctrl.onPointerMove(touch(130));
      expect([env.session.getStatus(), env.closed]).toEqual(["active", ["menu"]]);
      env.ctrl.onPointerCancel(1);
      expect([env.session.getStatus(), env.touchClaims(), ...env.counts()]).toEqual([
        "idle",
        0,
        0,
        0,
        false,
      ]);
    });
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
    const scroll = fakeScroll();
    const armed: number[] = [];
    const mkCtrl = (id: string, payload: DragPayload, handleOnly: boolean, onDisarm = () => {}) =>
      createNativeDragController(
        session,
        {
          ...timers,
          triggerHaptic: () => void (haptics += 1),
          lockScroll: scroll.lock,
          canDriveOverlayOnUI: () => true,
          seedOverlayOnUI: () => {},
          setActivationDistanceOnUI: () => {},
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
    expect([haptics, armed, scroll.locksTaken(), session.getStatus(), overlayWrites]).toEqual([
      1,
      [2],
      1,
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
    ctrl2.move(1, 20, 30);
    expect([session.isDraggingSource("r2"), scroll.isLocked(), disarms1]).toEqual([true, true, 1]);
    ctrl.finalize(2);
    expect([session.isDraggingSource("r2"), scroll.isLocked()]).toEqual([true, true]);
    ctrl2.end(1, true, 20, 60);
    expect([session.getStatus(), scroll.isLocked()]).toEqual(["idle", false]);

    // A drag that ends while another item is still held leaves the scroll to that item.
    ctrl.onHandleTouch("start", 10, 10);
    ctrl.beginPanTouch(4, 10, 10);
    timers.advance(180);
    ctrl2.beginPanTouch(2, 20, 20);
    timers.advance(180);
    ctrl.end(4, false, 10, 10);
    expect([session.getStatus(), scroll.isLocked()]).toEqual(["idle", true]);
    ctrl2.finalize(2);
    expect([session.getStatus(), scroll.isLocked()]).toEqual(["idle", false]);
  });

  it("ignores stale sid finalize/end/failPendingOnScroll during a new pending hold", () => {
    const timers = fakeClockTimers();
    const session = createDragSession();
    const armed: number[] = [];
    const ctrl = createNativeDragController(
      session,
      {
        ...timers,
        triggerHaptic: () => {},
        lockScroll: () => () => {},
        canDriveOverlayOnUI: () => true,
        seedOverlayOnUI: () => {},
        setActivationDistanceOnUI: () => {},
        markArmedOnUI: (sid: number) => void armed.push(sid),
        disarmOnUI: () => {},
      },
      { id: "r1", payload: ITEM_1, disabled: false, handleOnly: true, axis: "vertical" },
    );

    // Touch 1 begins then ends on handle before pan finalize(1) arrives on JS.
    ctrl.beginPanTouch(1, 10, 10);
    ctrl.onHandleTouch("start", 10, 10);
    ctrl.onHandleTouch("end");

    // Touch 2 starts on handle while finalize(1) is still in flight.
    ctrl.onHandleTouch("start", 20, 40);
    ctrl.finalize(1);
    ctrl.beginPanTouch(2, 20, 40);
    // Delayed stale callbacks for sid=1 must not cancel sid=2's pending hold.
    ctrl.failPendingOnScroll(1);
    ctrl.end(1, false, 10, 10);
    ctrl.finalize(1);

    timers.advance(180);
    expect([session.isDraggingSource("r1"), armed]).toEqual([true, [2]]);
  });
});

describe("decideNativePanMove", () => {
  it.each<
    [
      label: string,
      input: Omit<Parameters<typeof decideNativePanMove>[0], "activationDistance">,
      expected: NativePanMoveDecision,
    ]
  >([
    [
      "unarmed within 4px hold slop waits",
      { dx: 4, dy: 0, armed: false, axis: "vertical", hasSimultaneous: true },
      "wait",
    ],
    [
      "unarmed past 4px hold slop fails",
      { dx: 4.1, dy: 0, armed: false, axis: "vertical", hasSimultaneous: true },
      "fail",
    ],
    [
      "armed simultaneous vertical 1-2px jitter waits",
      { dx: 1, dy: 2, armed: true, axis: "vertical", hasSimultaneous: true },
      "wait",
    ],
    [
      "armed simultaneous vertical at 10px horizontal waits",
      { dx: 10, dy: 2, armed: true, axis: "vertical", hasSimultaneous: true },
      "wait",
    ],
    [
      "armed simultaneous vertical past 10px right swipe fails",
      { dx: 11, dy: 2, armed: true, axis: "vertical", hasSimultaneous: true },
      "fail",
    ],
    [
      "armed simultaneous vertical past 10px left swipe fails",
      { dx: -11, dy: 4, armed: true, axis: "vertical", hasSimultaneous: true },
      "fail",
    ],
    [
      "armed simultaneous vertical exact 45-degree diagonal waits",
      { dx: 12, dy: 12, armed: true, axis: "vertical", hasSimultaneous: true },
      "wait",
    ],
    [
      "armed simultaneous vertical at 5px vertical waits",
      { dx: 2, dy: 5, armed: true, axis: "vertical", hasSimultaneous: true },
      "wait",
    ],
    [
      "armed simultaneous vertical at 6px down activates",
      { dx: 2, dy: 6, armed: true, axis: "vertical", hasSimultaneous: true },
      "activate",
    ],
    [
      "armed simultaneous vertical at 6px up activates",
      { dx: 1, dy: -6, armed: true, axis: "vertical", hasSimultaneous: true },
      "activate",
    ],
    [
      "armed vertical without simultaneous gesture activates immediately",
      { dx: 1, dy: 0, armed: true, axis: "vertical", hasSimultaneous: false },
      "activate",
    ],
    [
      "armed horizontal with simultaneous gesture activates immediately",
      { dx: 1, dy: 0, armed: true, axis: "horizontal", hasSimultaneous: true },
      "activate",
    ],
  ])("%s", (_label, input, expected) => {
    expect(decideNativePanMove({ ...input, activationDistance: 0 })).toBe(expected);
  });
});

describe("NativeDragGroupController", () => {
  function setupGroup(axis: DragAxis = "vertical") {
    const timers = fakeClockTimers();
    const overlayWrites: Array<[number, number]> = [];
    const session = createDragSession({
      onOverlayPointerMove: (x, y) => overlayWrites.push([x, y]),
    });
    const drops: Array<{ id: string; x: number; y: number }> = [];
    session.registerTarget({
      id: "list-zone",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 400, height: 400 }),
      match: (p) =>
        p.kind === "sortable-item"
          ? {
              onDrop: ({ pointer }) =>
                void drops.push({ id: p.itemId, x: pointer.x, y: pointer.y }),
            }
          : null,
    });
    let haptics = 0;
    let disarms = 0;
    const scroll = fakeScroll();
    const armed: Array<{ sid: number; x: number; y: number; axis: DragAxis }> = [];
    const group = createNativeDragGroupController({
      ...timers,
      triggerHaptic: () => void (haptics += 1),
      lockScroll: scroll.lock,
      canDriveOverlayOnUI: () => true,
      seedOverlayOnUI: () => {},
      setActivationDistanceOnUI: () => {},
      markArmedOnUI: (sid, x, y, armedAxis) => void armed.push({ sid, x, y, axis: armedAxis }),
      disarmOnUI: () => void (disarms += 1),
    });

    const rowA = group.allocateRowToken();
    const rowB = group.allocateRowToken();
    const ends: Array<{ id: string; dropped: boolean }> = [];
    group.upsertRow(rowA, {
      session,
      overlay: null,
      source: {
        id: "r1",
        payload: ITEM_1,
        disabled: false,
        handleOnly: false,
        axis,
        onDragEnd: ({ dropped }) => void ends.push({ id: "r1", dropped }),
      },
    });
    group.upsertRow(rowB, {
      session,
      overlay: null,
      source: {
        id: "r2",
        payload: ITEM_2,
        disabled: false,
        handleOnly: true,
        axis,
        onDragEnd: ({ dropped }) => void ends.push({ id: "r2", dropped }),
      },
    });

    return {
      timers,
      session,
      group,
      rowA,
      rowB,
      drops,
      ends,
      overlayWrites,
      armed,
      locksTaken: scroll.locksTaken,
      state: () => ({
        haptics,
        disarms,
        scrollLocked: scroll.isLocked(),
        idle: group.isIdle(),
        status: session.getStatus(),
      }),
    };
  }

  it("ignores delayed stale sid finalize, end, and failPendingOnScroll from Row A during Row B pending hold", () => {
    const env = setupGroup();

    // Row A begins hold on sid=1, then finger lifts before pan finalize(1) reaches JS.
    env.group.beginPanTouch(1, 10, 20);
    env.group.onRowTouch(env.rowA, "start", false, 10, 20);
    expect(env.group.isIdle()).toBe(false);
    env.group.onRowTouch(env.rowA, "end", false);
    expect(env.group.isIdle()).toBe(true);

    // Row B touches its handle before finalize(1) arrives (waiting-pan), then sid=2 starts.
    env.group.onRowTouch(env.rowB, "start", true, 30, 120);
    env.group.finalize(1);
    expect(env.group.isIdle()).toBe(false);

    env.group.beginPanTouch(2, 30, 120);
    // Stale callbacks for sid=1 arrive mid-hold for sid=2 and must be ignored.
    env.group.failPendingOnScroll(1);
    env.group.end(1, false, 10, 20);
    env.group.finalize(1);

    env.timers.advance(179);
    expect(env.session.getStatus()).toBe("idle");
    env.timers.advance(1);
    expect(env.session.isDraggingSource("r2")).toBe(true);
    expect(env.armed).toEqual([{ sid: 2, x: 30, y: 120, axis: "vertical" }]);

    // Drop Row B cleanly.
    env.group.move(2, 30, 200);
    env.group.end(2, true, 30, 200);
    env.group.finalize(2);
    expect(env.drops).toEqual([{ id: "r2", x: 30, y: 200 }]);
    expect(env.state()).toEqual({
      haptics: 1,
      disarms: 1,
      scrollLocked: false,
      idle: true,
      status: "idle",
    });
  });

  it("blocks multi-touch hijack when Finger 2 touches Row B during Row A pending hold or active drag", () => {
    const env = setupGroup();

    // Finger 1 starts pending hold on Row A at (15, 50).
    env.group.onRowTouch(env.rowA, "start", false, 15, 50, 1, "f1");
    env.group.beginPanTouch(1, 15, 50);

    // Finger 2 touching, moving, or lifting on the SAME Row A must not cancel Finger 1's hold.
    expect(env.group.onRowTouch(env.rowA, "start", false, 90, 50, 2, "f2")).toBe(false);
    expect(env.group.onRowTouch(env.rowA, "move", false, 140, 50, 2, "f2")).toBe(false);
    expect(env.group.onRowTouch(env.rowA, "end", false, 0, 0, 1, "f2")).toBe(false);

    // Finger 2 touches Row B's handle, moves, and lifts while Finger 1 is still holding Row A.
    env.group.onRowTouch(env.rowB, "start", true, 40, 240, 2, "f2");
    env.group.onRowTouch(env.rowB, "move", true, 80, 300, 2, "f2");
    env.group.onRowTouch(env.rowB, "end", true, 0, 0, 1, "f2");
    // Even if touchCount were omitted, non-idle group still ignores Row B.
    env.group.onRowTouch(env.rowB, "start", true, 40, 240, 1, "f3");

    // Hold completes for Row A at Finger 1's coordinates — never hijacked by Row B.
    env.timers.advance(180);
    env.group.move(1, 15, 60);
    expect(env.session.isDraggingSource("r1")).toBe(true);
    expect(env.armed).toEqual([{ sid: 1, x: 15, y: 50, axis: "vertical" }]);

    // Second finger touching Row B during active drag is also ignored.
    env.group.onRowTouch(env.rowB, "start", true, 40, 240, 2);
    env.group.move(1, 15, 110);
    env.group.end(1, true, 15, 110);
    expect(env.drops).toEqual([{ id: "r1", x: 15, y: 110 }]);

    // Unclaimed pan on empty space cannot be hijacked by a second finger touching Row B.
    env.group.beginPanTouch(2, 5, 5);
    env.group.onRowTouch(env.rowB, "start", true, 40, 240, 2);
    env.timers.advance(180);
    expect(env.session.getStatus()).toBe("idle");
    env.group.finalize(2);
    expect(env.group.isIdle()).toBe(true);
  });

  it("handles group lifecycle: handleOnly gating, cancel, row unmount, and group dispose", () => {
    const env = setupGroup();

    // Row B is handleOnly=true: body touch does not arm.
    env.group.beginPanTouch(1, 20, 80);
    env.group.onRowTouch(env.rowB, "start", false, 20, 80);
    env.timers.advance(180);
    expect(env.session.getStatus()).toBe("idle");
    env.group.finalize(1);

    // Arm Row A, then cancel via finalize (e.g. horizontal close-swipe failed pan).
    env.group.beginPanTouch(2, 20, 80);
    env.group.onRowTouch(env.rowA, "start", false, 20, 80);
    env.timers.advance(180);
    env.group.move(2, 20, 90);
    expect(env.session.isDraggingSource("r1")).toBe(true);
    env.group.finalize(2);
    expect(env.ends).toEqual([{ id: "r1", dropped: false }]);
    expect(env.state().scrollLocked).toBe(false);
    expect(env.group.isIdle()).toBe(true);

    // Unmounting Row A while pending stops its hold cleanly.
    env.group.beginPanTouch(3, 20, 80);
    env.group.onRowTouch(env.rowA, "start", false, 20, 80);
    env.group.unregisterRow(env.rowA);
    env.timers.advance(180);
    expect([env.session.getStatus(), env.group.isIdle()]).toEqual(["idle", true]);
    env.group.finalize(3);

    // Unmounting Row B while active cancels drag and unlocks scroll.
    env.group.beginPanTouch(4, 20, 120);
    env.group.onRowTouch(env.rowB, "start", true, 20, 120);
    env.timers.advance(180);
    expect(env.session.isDraggingSource("r2")).toBe(true);
    env.group.unregisterRow(env.rowB);
    expect([env.session.getStatus(), env.state().scrollLocked, env.group.isIdle()]).toEqual([
      "idle",
      false,
      true,
    ]);
    expect(env.ends).toEqual([
      { id: "r1", dropped: false },
      { id: "r2", dropped: false },
    ]);

    // Re-register Row A, arm it, and dispose the group on unmount.
    const rowA2 = env.group.allocateRowToken();
    env.group.upsertRow(rowA2, {
      session: env.session,
      overlay: null,
      source: { id: "r1", payload: ITEM_1, disabled: false, handleOnly: false, axis: "vertical" },
    });
    env.group.beginPanTouch(5, 10, 10);
    env.group.onRowTouch(rowA2, "start", false, 10, 10);
    env.timers.advance(180);
    env.group.move(5, 10, 20);
    expect(env.session.isDraggingSource("r1")).toBe(true);
    env.group.dispose();
    expect([env.session.getStatus(), env.state().scrollLocked, env.group.isIdle()]).toEqual([
      "idle",
      false,
      true,
    ]);
    expect(env.overlayWrites).toEqual([]);
  });

  it("recovers when a previous unclaimed body tap finalizes after the next handle hold begins", () => {
    const env = setupGroup();

    // Touch 1 taps the body of handleOnly Row B: pan sid=1 stays unclaimed.
    env.group.beginPanTouch(1, 10, 50);

    // Touch 2 presses Row B's handle before delayed finalize(1) drains to JS.
    env.group.onRowTouch(env.rowB, "start", true, 30, 120, 1, "t2");
    env.group.finalize(1);
    expect(env.group.isIdle()).toBe(false);

    // Touch 2's real pan sid=2 arrives and arms Row B at Touch 2's coordinates.
    env.group.beginPanTouch(2, 30, 120);
    env.timers.advance(180);
    expect(env.session.isDraggingSource("r2")).toBe(true);
    expect(env.armed).toEqual([{ sid: 2, x: 30, y: 120, axis: "vertical" }]);
    env.group.end(2, true, 30, 180);
    env.group.finalize(2);

    // Same recovery when the previous unclaimed body touch scrolled before lifting.
    env.group.beginPanTouch(3, 10, 50);
    env.group.onRowTouch(env.rowB, "start", true, 30, 140, 1, "t3");
    env.group.failPendingOnScroll(3);
    env.group.finalize(3);
    env.group.beginPanTouch(4, 30, 140);
    env.timers.advance(180);
    expect(env.session.isDraggingSource("r2")).toBe(true);
    env.group.finalize(4);

    // Real early lift on a handle hold that matched unclaimed sid=5 still returns to idle on touch end.
    env.group.beginPanTouch(5, 30, 140);
    env.group.onRowTouch(env.rowB, "start", true, 30, 140, 1, "t4");
    env.group.finalize(5);
    env.group.onRowTouch(env.rowB, "end", true, 0, 0, 1, "t4");
    expect(env.group.isIdle()).toBe(true);
    env.group.beginPanTouch(6, 5, 5);
    env.timers.advance(180);
    expect(env.session.getStatus()).toBe("idle");
  });

  it("keeps scroll unlocked and returns to idle when onDragStart synchronously cancels activation", () => {
    const env = setupGroup();
    const rowCancel = env.group.allocateRowToken();
    env.group.upsertRow(rowCancel, {
      session: env.session,
      overlay: null,
      source: {
        id: "r-cancel",
        payload: ITEM_1,
        disabled: false,
        handleOnly: false,
        axis: "vertical",
        onDragStart: () => env.session.cancel(),
      },
    });

    env.group.onRowTouch(rowCancel, "start", false, 10, 20);
    env.group.beginPanTouch(1, 10, 20);
    env.timers.advance(180);
    env.group.move(1, 10, 30);
    expect(env.state()).toEqual({
      haptics: 1,
      disarms: 1,
      scrollLocked: false,
      idle: true,
      status: "idle",
    });
    expect(env.locksTaken()).toBe(1);
  });
});

describe("Native pan worklet pipeline", () => {
  function cell<T>(value: T): SharedCell<T> {
    return { value };
  }

  function setupPanPipeline(options?: {
    initialAxis?: DragAxis;
    hasSimultaneous?: boolean;
    overlay?: OverlayPair | null;
  }) {
    const timers = fakeClockTimers();
    const groupOverlay = options?.overlay ?? { x: cell(0), y: cell(0) };
    const state: NativePanWorkletState = {
      inGesture: cell(false),
      primaryTouchId: cell(-1),
      primaryX: cell(0),
      primaryY: cell(0),
      panSid: cell(0),
      armed: cell(false),
      armedSid: cell(0),
      armedAxis: cell<DragAxis>(options?.initialAxis ?? "vertical"),
      driveOverlayOnUI: cell(false),
      activated: cell(false),
      startX: cell(0),
      startY: cell(0),
      activationDistance: cell(0),
    };
    const scroll = fakeScroll();
    let haptics = 0;
    const host = createNativePanHost({
      state,
      getOverlay: () => groupOverlay,
      triggerHaptic: () => void (haptics += 1),
      lockScroll: scroll.lock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    const group = createNativeDragGroupController(host);
    const hasSimultaneous = options?.hasSimultaneous ?? true;

    return {
      timers,
      state,
      group,
      groupOverlay,
      isScrollLocked: scroll.isLocked,
      haptics: () => haptics,
      touchesDown: (id: number, x: number, y: number, numberOfTouches = 1) => {
        const started = stepNativePanTouchesDown(state, {
          changedTouches: [{ id, absoluteX: x, absoluteY: y }],
          numberOfTouches,
        });
        if (started) group.beginPanTouch(started.sid, started.x, started.y);
      },
      touchesMove: (id: number, x: number, y: number, numberOfTouches = 1) => {
        const res = stepNativePanTouchesMove(
          state,
          { changedTouches: [{ id, absoluteX: x, absoluteY: y }], numberOfTouches },
          hasSimultaneous,
        );
        if (res.action === "fail" && res.failPendingSid !== null) {
          group.failPendingOnScroll(res.failPendingSid);
        }
        if (res.action === "activate") {
          const lifted = stepNativePanUpdate(state, groupOverlay);
          if (lifted) group.move(lifted.sid, lifted.x, lifted.y);
        }
        return res.action;
      },
      touchesUp: (id: number, x: number, y: number, numberOfTouches: number) =>
        stepNativePanTouchesUp(state, {
          changedTouches: [{ id, absoluteX: x, absoluteY: y }],
          numberOfTouches,
        }),
      touchesCancelled: () => stepNativePanTouchesCancelled(state),
      update: () => {
        const updated = stepNativePanUpdate(state, groupOverlay);
        if (updated) group.move(updated.sid, updated.x, updated.y);
      },
      end: (ok: boolean) => {
        const ended = stepNativePanEnd(state);
        group.end(ended.sid, ok, ended.x, ended.y);
      },
      finalize: () => {
        const sid = stepNativePanFinalize(state);
        group.finalize(sid);
      },
    };
  }

  it("tracks the primary finger through active Android multi-touch movement and release", () => {
    const groupOverlay = { x: cell(0), y: cell(0) };
    const env = setupPanPipeline({ hasSimultaneous: true, overlay: groupOverlay });
    const drops: Array<{ id: string; x: number; y: number }> = [];
    const session = createDragSession();
    session.registerTarget({
      id: "list",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 400, height: 600 }),
      match: (p) =>
        p.kind === "sortable-item"
          ? {
              onDrop: ({ pointer }) =>
                void drops.push({ id: p.itemId, x: pointer.x, y: pointer.y }),
            }
          : null,
    });
    const rowA = env.group.allocateRowToken();
    env.group.upsertRow(rowA, {
      session,
      overlay: groupOverlay,
      source: { id: "r1", payload: ITEM_1, disabled: false, handleOnly: false, axis: "vertical" },
    });

    // Neither a touch down nor a hold may move the preview: another drag may be using it.
    groupOverlay.x.value = 77;
    groupOverlay.y.value = 88;
    env.group.onRowTouch(rowA, "start", false, 20, 100, 1, "f1");
    env.touchesDown(1, 20, 100);
    expect([groupOverlay.x.value, groupOverlay.y.value]).toEqual([77, 88]);

    // Hold 180ms to arm, then move Finger 1 vertically to activate.
    env.timers.advance(180);
    expect([groupOverlay.x.value, groupOverlay.y.value, env.isScrollLocked()]).toEqual([
      77,
      88,
      true,
    ]);
    expect(env.touchesMove(1, 20, 112)).toBe("activate");
    expect([groupOverlay.x.value, groupOverlay.y.value]).toEqual([20, 112]);
    env.update();
    expect([groupOverlay.x.value, groupOverlay.y.value]).toEqual([20, 112]);

    // Finger 2 touches down and moves far away while Finger 1 stays at (20, 112):
    // preview and session stay locked to Finger 1 instead of averaging with Finger 2.
    env.touchesDown(2, 300, 500, 2);
    expect(env.touchesMove(2, 300, 550, 2)).toBe("none");
    env.update();
    expect([groupOverlay.x.value, groupOverlay.y.value]).toEqual([20, 112]);

    // Finger 1 moves to (20, 180) and lifts while Finger 2 remains down:
    // touchesUp triggers sm.end(), and drop uses Finger 1's (20, 180), not Finger 2's (300, 550).
    env.touchesMove(1, 20, 180, 2);
    env.update();
    expect(env.touchesUp(1, 20, 180, 1)).toBe("end");
    env.end(true);
    env.finalize();
    expect(drops).toEqual([{ id: "r1", x: 20, y: 180 }]);
    expect(env.isScrollLocked()).toBe(false);
  });

  it("yields to horizontal close-swipe after arming, aligns armed source axis, and isolates separate provider overlays", () => {
    const groupOverlay = { x: cell(0), y: cell(0) };
    const env = setupPanPipeline({
      initialAxis: "vertical",
      hasSimultaneous: true,
      overlay: groupOverlay,
    });
    const session1 = createDragSession();
    const provider2Overlay: Array<[number, number]> = [];
    const session2 = createDragSession({
      onOverlayPointerMove: (x, y) => provider2Overlay.push([x, y]),
    });
    const otherOverlay = { x: cell(0), y: cell(0) };

    const verticalRow = env.group.allocateRowToken();
    const horizontalRow = env.group.allocateRowToken();
    env.group.upsertRow(verticalRow, {
      session: session1,
      overlay: groupOverlay,
      source: { id: "v", payload: ITEM_1, disabled: false, handleOnly: false, axis: "vertical" },
    });
    env.group.upsertRow(horizontalRow, {
      session: session2,
      overlay: otherOverlay,
      source: { id: "h", payload: ITEM_2, disabled: false, handleOnly: false, axis: "horizontal" },
    });

    // Armed vertical row yields to horizontal close-swipe and restores scrolling on finalize.
    env.group.onRowTouch(verticalRow, "start", false, 50, 100);
    env.touchesDown(1, 50, 100);
    env.timers.advance(180);
    expect(env.isScrollLocked()).toBe(true);
    expect(env.touchesMove(1, 62, 102)).toBe("fail");
    env.finalize();
    expect([session1.getStatus(), env.isScrollLocked()]).toEqual(["idle", false]);

    // Armed touch cancelled before activation fails cleanly.
    env.group.onRowTouch(verticalRow, "start", false, 50, 100);
    env.touchesDown(1, 50, 100);
    env.timers.advance(180);
    expect(env.touchesCancelled()).toBe("fail");
    env.finalize();
    expect([session1.getStatus(), env.isScrollLocked()]).toEqual(["idle", false]);

    // Horizontal source in a vertical simultaneous group uses its own authoritative axis to activate
    // on horizontal movement and drives its own provider's overlay without touching groupOverlay.
    groupOverlay.x.value = 11;
    groupOverlay.y.value = 22;
    env.group.onRowTouch(horizontalRow, "start", false, 40, 80);
    env.touchesDown(1, 40, 80);
    env.timers.advance(180);
    expect(env.touchesMove(1, 55, 95)).toBe("activate");
    env.update();
    expect([groupOverlay.x.value, groupOverlay.y.value]).toEqual([11, 22]);
    expect(provider2Overlay).toEqual([
      [40, 80],
      [55, 80],
      [55, 80],
    ]);
    env.end(true);
    env.finalize();
    expect([session2.getStatus(), env.isScrollLocked()]).toEqual(["idle", false]);

    // Unmounting rows removes both registrations so neither token can claim a subsequent touch.
    env.group.unregisterRow(verticalRow);
    expect(env.group.onRowTouch(verticalRow, "start", false, 50, 100)).toBe(false);
    env.group.unregisterRow(horizontalRow);
    expect(env.group.onRowTouch(horizontalRow, "start", false, 40, 80)).toBe(false);
    expect(env.group.isIdle()).toBe(true);
  });

  it("seeds driver-owned overlay coordinates and OverlaySnapshot.startPointer before emitting overlaySubs on activation", () => {
    const groupOverlay = { x: cell(0), y: cell(0) };
    const env = setupPanPipeline({ initialAxis: "vertical", overlay: groupOverlay });
    const session = createDragSession();
    const observedAtMount: Array<{
      x: number;
      y: number;
      startPointer: { x: number; y: number } | undefined;
    }> = [];
    session.subscribeOverlay(() => {
      const snap = session.getOverlaySnapshot();
      if (!snap) return;
      observedAtMount.push({
        x: groupOverlay.x.value,
        y: groupOverlay.y.value,
        startPointer: snap.startPointer,
      });
    });

    const row = env.group.allocateRowToken();
    env.group.upsertRow(row, {
      session,
      overlay: groupOverlay,
      source: {
        id: "alpha",
        payload: ITEM_1,
        disabled: false,
        handleOnly: true,
        axis: "vertical",
        renderPreview: () => "preview",
      },
    });

    env.group.onRowTouch(row, "start", true, 32, 420);
    env.touchesDown(1, 32, 420);
    env.timers.advance(180);

    expect(observedAtMount).toEqual([
      {
        x: 32,
        y: 420,
        startPointer: { x: 32, y: 420 },
      },
    ]);
    env.finalize();
  });

  it("preserves an active drag across virtualized row unmount when preserveActive is set and still drops cleanly", () => {
    const env = setupPanPipeline({ initialAxis: "vertical" });
    const groupOverlay = { x: cell(0), y: cell(0) };
    const session = createDragSession();
    const drops: Array<{ x: number; y: number }> = [];
    session.registerTarget({
      id: "list",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 300, height: 1000 }),
      match: () => ({ onDrop: (ctx) => void drops.push({ x: ctx.pointer.x, y: ctx.pointer.y }) }),
    });

    const row = env.group.allocateRowToken();
    env.group.upsertRow(row, {
      session,
      overlay: groupOverlay,
      source: {
        id: "r0",
        payload: ITEM_1,
        disabled: false,
        handleOnly: true,
        axis: "vertical",
      },
    });

    env.group.onRowTouch(row, "start", true, 40, 40);
    env.touchesDown(1, 40, 40);
    env.timers.advance(180);
    expect([session.getStatus(), env.isScrollLocked()]).toEqual(["active", true]);

    // Virtualized FlatList unmounts the hidden source row far offscreen during auto-scroll.
    env.group.unregisterRow(row, { preserveActive: true });
    expect([session.getStatus(), env.isScrollLocked()]).toEqual(["active", true]);

    expect(env.touchesMove(1, 40, 620)).toBe("activate");
    env.update();
    env.end(true);
    env.finalize();
    expect([session.getStatus(), env.isScrollLocked()]).toEqual(["idle", false]);
    expect(drops).toEqual([{ x: 40, y: 620 }]);
  });

  describe("touch on an item body", () => {
    function setupItem() {
      const overlay = { x: cell(0), y: cell(0) };
      const env = setupPanPipeline({
        initialAxis: "horizontal",
        hasSimultaneous: false,
        overlay,
      });
      const session = createDragSession();
      const drops: Array<{ x: number; y: number }> = [];
      const touchHolds = createTouchHolds();
      const closed: string[] = [];
      session.registerTarget({
        id: "strip",
        disabled: false,
        priority: 0,
        depth: 0,
        scrollContainerIds: [],
        measure: (cb) => cb({ x: 0, y: 0, width: 800, height: 400 }),
        match: () => ({ onDrop: (ctx) => void drops.push({ x: ctx.pointer.x, y: ctx.pointer.y }) }),
      });
      const row = env.group.allocateRowToken();
      env.group.upsertRow(row, {
        session,
        overlay,
        source: {
          id: "tab",
          payload: ITEM_1,
          disabled: false,
          handleOnly: false,
          touchHolds,
          axis: "horizontal",
        },
      });
      return {
        ...env,
        session,
        overlay,
        drops,
        closed,
        press: () => {
          env.group.onRowTouch(row, "start", false, 100, 20);
          env.touchesDown(1, 100, 20);
        },
        openMenu: () => touchHolds.openMenu(() => void closed.push("menu")),
        release: (x: number, y: number) => {
          env.touchesMove(1, x, y);
          const action = env.touchesUp(1, x, y, 0);
          if (action === "none") env.end(true);
          env.finalize();
        },
        settled: () => [session.getStatus(), env.group.isIdle(), env.isScrollLocked()],
      };
    }

    it("opens the menu on a still or trembling hold and never lifts the item", () => {
      const env = setupItem();
      env.press();
      env.timers.advance(180);
      expect([env.haptics(), env.session.getStatus(), env.isScrollLocked()]).toEqual([
        1,
        "idle",
        true,
      ]);
      expect(env.touchesMove(1, 102, 21)).toBe("none");
      expect(env.openMenu()).toBe(true);
      expect(env.touchesMove(1, 99, 22)).toBe("none");
      env.release(101, 20);
      expect([...env.settled(), env.closed, env.drops]).toEqual(["idle", true, false, [], []]);
    });

    it("leaves a swipe before the hold to the scroll view", () => {
      const env = setupItem();
      env.press();
      env.timers.advance(100);
      expect(env.touchesMove(1, 105, 20)).toBe("fail");
      env.finalize();
      env.timers.advance(500);
      expect([env.haptics(), ...env.settled()]).toEqual([0, "idle", true, false]);
    });

    it("drags after a 10px move from the hold, tracks the finger, and refuses a late menu", () => {
      const env = setupItem();
      env.press();
      env.timers.advance(180);
      expect(env.touchesMove(1, 109, 20)).toBe("none");
      expect(env.session.getStatus()).toBe("idle");
      expect(env.touchesMove(1, 110, 20)).toBe("activate");
      expect([env.haptics(), env.session.getStatus(), env.overlay.x.value]).toEqual([
        1,
        "active",
        110,
      ]);
      expect(env.openMenu()).toBe(false);
      env.touchesMove(1, 160, 44);
      env.update();
      expect([env.overlay.x.value, env.overlay.y.value]).toEqual([160, 20]);
      env.release(200, 44);
      expect([...env.settled(), env.drops]).toEqual(["idle", true, false, [{ x: 200, y: 20 }]]);
      expect(env.openMenu()).toBe(true);
    });

    it("closes an open menu and drags after a 30px move", () => {
      const env = setupItem();
      env.press();
      env.timers.advance(180);
      env.openMenu();
      expect(env.touchesMove(1, 129, 20)).toBe("none");
      expect([env.session.getStatus(), env.closed]).toEqual(["idle", []]);
      expect(env.touchesMove(1, 130, 20)).toBe("activate");
      expect([env.session.getStatus(), env.closed]).toEqual(["active", ["menu"]]);
      env.release(180, 20);
      expect([...env.settled(), env.drops]).toEqual(["idle", true, false, [{ x: 180, y: 20 }]]);
    });

    it("cleans up a cancelled hold and ignores a second finger", () => {
      const env = setupItem();
      env.press();
      env.timers.advance(180);
      env.touchesDown(2, 300, 20, 2);
      expect(env.touchesMove(2, 400, 20, 2)).toBe("none");
      expect(env.session.getStatus()).toBe("idle");
      expect(env.touchesCancelled()).toBe("fail");
      env.finalize();
      expect([...env.settled(), env.closed]).toEqual(["idle", true, false, []]);

      // The next hold starts from the short distance again, even after a menu raised it.
      env.press();
      env.timers.advance(180);
      env.openMenu();
      env.release(100, 20);
      env.press();
      env.timers.advance(180);
      expect(env.touchesMove(1, 110, 20)).toBe("activate");
      env.release(110, 20);
      expect(env.settled()).toEqual(["idle", true, false]);
    });
  });
});
