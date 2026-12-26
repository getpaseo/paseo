import { describe, expect, it } from "vitest";
import type { DragPayload, DropContext, WindowRect } from "../types";
import {
  clampScrollOffset,
  computeContainerEdgeVelocity,
  type AutoScrollScheduler,
} from "./auto-scroll";
import { createDragRegistry } from "./registry";
import { createDragSession } from "./session";
import type { MeasuredTargetRect, ScrollContainerMetrics } from "./types";

interface FakeNode {
  readonly id: string;
  rect: WindowRect;
  depth?: number;
}

function createFakeScheduler(initialMs = 0) {
  let nowMs = initialMs;
  let nextHandle = 1;
  const frames = new Map<number, (timestampMs: number) => void>();
  const scheduler: AutoScrollScheduler = {
    requestFrame: (cb) => {
      const h = nextHandle++;
      frames.set(h, cb);
      return h;
    },
    cancelFrame: (h) => {
      frames.delete(h);
    },
  };
  return {
    scheduler,
    stepFrame(deltaMs = 16.667) {
      nowMs += deltaMs;
      const batch = Array.from(frames.values());
      frames.clear();
      for (const cb of batch) cb(nowMs);
    },
    pendingCount: () => frames.size,
  };
}

const filePayload = (path = "src/app.ts"): DragPayload => ({
  kind: "workspace-file",
  serverId: "srv-1",
  workspaceId: "ws-1",
  path,
});

const tabPayload = (tabId = "tab-1"): DragPayload => ({
  kind: "workspace-tab",
  paneId: "pane-1",
  tabId,
});

function createMeasureSpy() {
  let count = 0;
  return {
    measureNode(node: unknown): MeasuredTargetRect | null {
      count += 1;
      const fake = node as FakeNode | null;
      return fake ? { rect: { ...fake.rect }, depth: fake.depth ?? 0 } : null;
    },
    getCount: () => count,
  };
}

describe("core DnD session state machine", () => {
  it("transitions idle -> pending -> active -> drop with one-shot measurement and 0 notifications on steady move", () => {
    const spy = createMeasureSpy();
    const overlayActive: boolean[] = [];
    const session = createDragSession({
      measureNode: spy.measureNode,
      overlaySink: {
        setActive: (v) => overlayActive.push(v),
        setPosition: () => {},
      },
    });

    const node: FakeNode = {
      id: "composer",
      rect: { x: 100, y: 100, width: 200, height: 100 },
      depth: 1,
    };
    const log: string[] = [];
    const droppedCtx: { current: DropContext | null } = { current: null };

    session.registerTarget({
      id: "composer",
      priority: 0,
      disabled: false,
      accepts: (p) => p.kind === "workspace-file",
      getNode: () => node,
      onEnter: (ctx) => log.push(`enter:${ctx.localPoint.x},${ctx.localPoint.y}`),
      onMove: (ctx) => log.push(`move:${ctx.localPoint.x},${ctx.localPoint.y}`),
      onLeave: () => log.push("leave"),
      onDrop: (ctx) => {
        droppedCtx.current = ctx;
        log.push(`drop:${ctx.localPoint.x},${ctx.localPoint.y}`);
      },
    });

    expect(spy.getCount()).toBe(0);
    let pendingCleanups = 0;
    expect(
      session.beginPending({
        sourceId: "f1",
        startX: 10,
        startY: 20,
        cleanup: () => {
          pendingCleanups += 1;
        },
      }),
    ).toBe(true);
    expect(spy.getCount()).toBe(0);

    let activeCleanups = 0;
    const ends: boolean[] = [];
    expect(
      session.activate({
        sourceId: "f1",
        payload: filePayload(),
        startX: 10,
        startY: 20,
        onDragStart: () => log.push("start"),
        onDragEnd: ({ dropped }) => {
          ends.push(dropped);
          log.push(`end:${dropped}`);
        },
        cleanup: () => {
          activeCleanups += 1;
        },
      }),
    ).toBe(true);
    // Pending cleanup runs exactly once when transitioning into active.
    expect(pendingCleanups).toBe(1);
    expect(spy.getCount()).toBe(1);

    let notifications = 0;
    const unsub = session.subscribe(() => {
      notifications += 1;
    });
    session.move(150, 140);
    expect(notifications).toBe(1);
    session.move(160, 145);
    session.move(170, 150);
    session.move(180, 155);
    expect(notifications).toBe(1);
    expect(spy.getCount()).toBe(1);

    expect(session.drop()).toBe(true);
    expect(session.getState()).toEqual({ status: "idle" });
    expect(pendingCleanups).toBe(1);
    expect(activeCleanups).toBe(1);
    expect(ends).toEqual([true]);
    expect(droppedCtx.current?.localPoint).toEqual({ x: 80, y: 55 });
    expect(droppedCtx.current?.pointer).toEqual({ x: 180, y: 155, dx: 170, dy: 135 });
    expect(overlayActive.at(-1)).toBe(false);
    expect(log).toEqual([
      "start",
      "enter:50,40",
      "move:50,40",
      "move:60,45",
      "move:70,50",
      "move:80,55",
      "drop:80,55",
      "leave",
      "end:true",
    ]);
    unsub();
  });

  it("releases pending cleanup on activation even when active has no cleanup, and cancels cleanly on unmount", () => {
    const spy = createMeasureSpy();
    const session = createDragSession({ measureNode: spy.measureNode });
    const events: string[] = [];
    session.registerTarget({
      id: "composer",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "composer", rect: { x: 0, y: 0, width: 300, height: 300 } }),
      onEnter: () => events.push("enter"),
      onLeave: () => events.push("leave"),
      onDrop: () => events.push("drop"),
    });

    let pendingCleanups = 0;
    session.beginPending({
      sourceId: "src-a",
      startX: 50,
      startY: 50,
      cleanup: () => {
        pendingCleanups += 1;
      },
    });
    session.activate({
      sourceId: "src-a",
      payload: filePayload(),
      startX: 50,
      startY: 50,
      onDragEnd: ({ dropped }) => events.push(`end:${dropped}`),
    });
    expect(pendingCleanups).toBe(1);

    session.cancelSource("other");
    expect(session.getState().status).toBe("active");
    session.cancelSource("src-a");
    session.cancel();
    expect(session.getState()).toEqual({ status: "idle" });
    expect(pendingCleanups).toBe(1);
    expect(events).toEqual(["enter", "leave", "end:false"]);
  });

  it("cancels pending drags and enforces axis locking consistently", () => {
    const spy = createMeasureSpy();
    const positions: Array<{ x: number; y: number }> = [];
    const session = createDragSession({
      measureNode: spy.measureNode,
      overlaySink: { setActive: () => {}, setPosition: (x, y) => positions.push({ x, y }) },
    });

    let pendingCleaned = false;
    session.beginPending({
      sourceId: "s1",
      startX: 0,
      startY: 0,
      cleanup: () => {
        pendingCleaned = true;
      },
    });
    session.cancel();
    expect(pendingCleaned).toBe(true);

    let dropped = false;
    session.registerTarget({
      id: "row-2",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "row-2", rect: { x: 40, y: 120, width: 100, height: 40 } }),
      onDrop: () => {
        dropped = true;
      },
    });
    session.activate({
      sourceId: "row-1",
      payload: { kind: "sortable-item", groupId: "g", itemId: "1", index: 0 },
      startX: 80,
      startY: 50,
      axis: "vertical",
    });
    session.move(500, 140);
    expect(positions.at(-1)).toEqual({ x: 80, y: 140 });
    expect(session.drop()).toBe(true);
    expect(dropped).toBe(true);
  });
});

describe("registration lifetime and stale async snapshot isolation", () => {
  it("prevents removed targets from receiving drops after updateTarget or in-flight measurement, without clobbering replacements", async () => {
    const spy = createMeasureSpy();
    const session = createDragSession({ measureNode: spy.measureNode });
    const drops: string[] = [];

    // 1. register -> update -> unregister must remove target from subsequent drags.
    const handle = session.registerTarget({
      id: "t1",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "t1", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("v1"),
    });
    handle.update({
      id: "t1",
      priority: 1,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "t1", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("v2"),
    });
    handle.unregister();

    session.activate({ sourceId: "s", payload: filePayload(), startX: 50, startY: 50 });
    expect(session.drop()).toBe(false);
    expect(drops).toEqual([]);

    // 2. A stale disposer must leave a newer registration with the same ID intact.
    const oldHandle = session.registerTarget({
      id: "same-id",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "same-id", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("old"),
    });
    session.registerTarget({
      id: "same-id",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "same-id", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("new"),
    });
    oldHandle.unregister();

    session.activate({ sourceId: "s2", payload: filePayload(), startX: 50, startY: 50 });
    expect(session.drop()).toBe(true);
    expect(drops).toEqual(["new"]);

    // 3. Unregistering while async measurement is in flight prevents the resolved measurement from landing.
    const pendingResolvers: Array<(v: MeasuredTargetRect | null) => void> = [];
    const registry = createDragRegistry({
      measureNode: () =>
        new Promise<MeasuredTargetRect | null>((resolve) => {
          pendingResolvers.push(resolve);
        }),
    });
    const ephemeral = registry.registerTarget({
      id: "ephemeral",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "ephemeral" }),
      onDrop: () => {},
    });
    const snap1 = registry.snapshotForDrag({
      dragId: 1,
      payload: filePayload(),
      onAsyncSnapshotReady: () => {},
    });
    ephemeral.unregister();
    pendingResolvers[0]?.({ rect: { x: 0, y: 0, width: 100, height: 100 }, depth: 1 });
    await snap1;
    expect(registry.getSnapshottedTargets()).toHaveLength(0);

    // 4. Stale async snapshot from drag 1 cannot leak into active drag 2.
    registry.registerTarget({
      id: "t-async",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "t-async" }),
      onDrop: () => {},
    });
    const readyIds: number[] = [];
    const drag1Snap = registry.snapshotForDrag({
      dragId: 10,
      payload: filePayload(),
      onAsyncSnapshotReady: (id) => readyIds.push(id),
    });
    const drag2Snap = registry.snapshotForDrag({
      dragId: 11,
      payload: filePayload(),
      onAsyncSnapshotReady: (id) => readyIds.push(id),
    });
    // Resolve drag 1's stale measurement after drag 2 has already started.
    pendingResolvers[1]?.({ rect: { x: 999, y: 999, width: 50, height: 50 }, depth: 1 });
    await drag1Snap;
    expect(registry.getSnapshottedTargets()).toHaveLength(0);
    expect(readyIds).toEqual([]);

    pendingResolvers[2]?.({ rect: { x: 10, y: 10, width: 80, height: 80 }, depth: 2 });
    await drag2Snap;
    expect(registry.getSnapshottedTargets().map((t) => t.rect)).toEqual([
      { x: 10, y: 10, width: 80, height: 80 },
    ]);
    expect(readyIds).toEqual([11]);
  });
});

describe("payload-filtered nested collision detection", () => {
  it("never lets an incompatible inner target shadow an accepting outer target", () => {
    const spy = createMeasureSpy();
    const session = createDragSession({ measureNode: spy.measureNode });
    const drops: string[] = [];
    session.registerTarget({
      id: "composer",
      priority: 0,
      disabled: false,
      accepts: (p) => p.kind === "workspace-file",
      getNode: () => ({ id: "composer", rect: { x: 0, y: 0, width: 500, height: 500 }, depth: 2 }),
      onDrop: () => drops.push("composer"),
    });
    session.registerTarget({
      id: "tab-slot",
      priority: 100,
      disabled: false,
      accepts: (p) => p.kind === "workspace-tab",
      getNode: () => ({
        id: "tab-slot",
        rect: { x: 50, y: 50, width: 100, height: 40 },
        depth: 10,
      }),
      onDrop: () => drops.push("tab-slot"),
    });

    session.activate({ sourceId: "file", payload: filePayload(), startX: 75, startY: 70 });
    expect(spy.getCount()).toBe(1);
    expect(session.drop()).toBe(true);
    expect(drops).toEqual(["composer"]);
  });

  it("breaks overlap by highest priority first, then deepest tree depth (independent of size or registration order)", () => {
    const spy = createMeasureSpy();
    const session = createDragSession({ measureNode: spy.measureNode });
    const drops: string[] = [];
    const identicalRect: WindowRect = { x: 0, y: 0, width: 400, height: 400 };

    // Register deeper target FIRST with identical rect so neither size nor sequence can favor it.
    session.registerTarget({
      id: "deep",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "deep", rect: identicalRect, depth: 6 }),
      onDrop: () => drops.push("deep"),
    });
    session.registerTarget({
      id: "shallow",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "shallow", rect: identicalRect, depth: 2 }),
      onDrop: () => drops.push("shallow"),
    });

    session.activate({ sourceId: "t1", payload: tabPayload(), startX: 100, startY: 100 });
    session.drop();
    expect(drops).toEqual(["deep"]);

    session.registerTarget({
      id: "high",
      priority: 5,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "high", rect: identicalRect, depth: 1 }),
      onDrop: () => drops.push("high"),
    });
    session.activate({ sourceId: "t2", payload: tabPayload(), startX: 100, startY: 100 });
    session.drop();
    expect(drops).toEqual(["deep", "high"]);
  });
});

describe("clamped auto-scroll, viewport clipping, and stationary-pointer re-hit-testing", () => {
  it("clips hidden rows outside the scroll viewport and associates offscreen native rows without explicit container IDs", () => {
    expect(clampScrollOffset(-50, 200, 500)).toBe(0);
    expect(clampScrollOffset(999, 200, 500)).toBe(300);
    expect(clampScrollOffset(50, 400, 200)).toBe(0);

    const box = {
      axis: "vertical" as const,
      rect: { x: 0, y: 100, width: 200, height: 300 },
      edgePx: 50,
      maxSpeedPx: 20,
    };
    expect(computeContainerEdgeVelocity(box, 100, 250)).toBe(0);
    expect(computeContainerEdgeVelocity(box, 100, 100)).toBeCloseTo(-20);
    expect(computeContainerEdgeVelocity(box, 100, 400)).toBeCloseTo(20);

    const spy = createMeasureSpy();
    const clock = createFakeScheduler(1000);
    const session = createDragSession({ measureNode: spy.measureNode, scheduler: clock.scheduler });
    const metrics: ScrollContainerMetrics = {
      scrollOffset: 0,
      viewportSize: 200,
      contentSize: 260,
    };
    const applied: number[] = [];

    const scrollHandle = session.registerScrollContainer({
      id: "sc",
      axis: "vertical",
      edgePx: 50,
      maxSpeedPx: 20,
      disabled: false,
      getNode: () => ({ id: "sc", rect: { x: 0, y: 0, width: 240, height: 200 } }),
      getMetrics: () => metrics,
      scrollTo: (next) => {
        metrics.scrollOffset = next;
        applied.push(next);
      },
    });

    const events: string[] = [];
    // Neither row passes explicit scrollContainerId (native/GPUI scenario without DOM `.contains`).
    session.registerTarget({
      id: "row-1",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "row-1", rect: { x: 0, y: 160, width: 240, height: 40 } }),
      onEnter: () => events.push("enter:row-1"),
      onLeave: () => events.push("leave:row-1"),
      onDrop: () => events.push("drop:row-1"),
    });
    session.registerTarget({
      id: "row-2",
      priority: 0,
      disabled: false,
      accepts: () => true,
      getNode: () => ({ id: "row-2", rect: { x: 0, y: 200, width: 240, height: 60 } }),
      onEnter: () => events.push("enter:row-2"),
      onLeave: () => events.push("leave:row-2"),
      onDrop: () => events.push("drop:row-2"),
    });

    // Pointer at y=220 is outside the y=0..200 viewport: hidden row-2 MUST NOT win hover or drop.
    session.activate({
      sourceId: "clip-test",
      payload: { kind: "sortable-item", groupId: "g", itemId: "0", index: 0 },
      startX: 100,
      startY: 220,
    });
    expect(session.drop()).toBe(false);
    expect(events).toEqual([]);

    // Activate at y=195 (near bottom edge of 200px viewport) over row-1.
    session.activate({
      sourceId: "drag",
      payload: { kind: "sortable-item", groupId: "g", itemId: "0", index: 0 },
      startX: 100,
      startY: 195,
    });
    expect(events).toEqual(["enter:row-1"]);
    expect(clock.pendingCount()).toBe(1);

    // Step 1 frame without moving pointer: offscreen row-2 shifts into y=182..242 and wins hover.
    clock.stepFrame(16.667);
    expect(applied[0]).toBeCloseTo(18, 0);
    expect(events).toEqual(["enter:row-1", "leave:row-1", "enter:row-2"]);

    // Disabling the scroll container mid-drag immediately stops any queued frame from scrolling.
    scrollHandle.update({
      id: "sc",
      axis: "vertical",
      edgePx: 50,
      maxSpeedPx: 20,
      disabled: true,
      getNode: () => ({ id: "sc", rect: { x: 0, y: 0, width: 240, height: 200 } }),
      getMetrics: () => metrics,
      scrollTo: (next) => {
        metrics.scrollOffset = next;
        applied.push(next);
      },
    });
    const offsetsBeforeDisable = applied.length;
    clock.stepFrame(16.667);
    expect(applied.length).toBe(offsetsBeforeDisable);
    expect(clock.pendingCount()).toBe(0);

    // Re-enable and run to clamp limit (maxOffset = 60).
    scrollHandle.update({
      id: "sc",
      axis: "vertical",
      edgePx: 50,
      maxSpeedPx: 20,
      disabled: false,
      getNode: () => ({ id: "sc", rect: { x: 0, y: 0, width: 240, height: 200 } }),
      getMetrics: () => metrics,
      scrollTo: (next) => {
        metrics.scrollOffset = next;
        applied.push(next);
      },
    });
    for (let i = 0; i < 4; i += 1) clock.stepFrame(16.667);
    expect(applied.at(-1)).toBe(60);
    expect(clock.pendingCount()).toBe(0);
    expect(session.drop()).toBe(true);
    expect(events).toEqual([
      "enter:row-1",
      "leave:row-1",
      "enter:row-2",
      "drop:row-2",
      "leave:row-2",
    ]);
  });
});
