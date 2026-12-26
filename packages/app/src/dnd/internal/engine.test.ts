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

type FilePayload = Extract<DragPayload, { kind: "workspace-file" }>;
type TabPayload = Extract<DragPayload, { kind: "workspace-tab" }>;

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

function createDeferredMeasure() {
  const resolvers = new Map<string, (value: MeasuredTargetRect | null) => void>();
  return {
    measureNode(node: unknown): Promise<MeasuredTargetRect | null> {
      const id = (node as { id: string }).id;
      return new Promise((resolve) => {
        resolvers.set(id, resolve);
      });
    },
    resolve(id: string, value: MeasuredTargetRect | null) {
      const fn = resolvers.get(id);
      if (!fn) throw new Error(`No pending measurement for ${id}`);
      resolvers.delete(id);
      fn(value);
    },
  };
}

function createNativeMeasureHost(rect: WindowRect) {
  return {
    measureInWindow(callback: (x: number, y: number, width: number, height: number) => void) {
      callback(rect.x, rect.y, rect.width, rect.height);
    },
  };
}

function isFilePayload(p: DragPayload): p is FilePayload {
  return p.kind === "workspace-file";
}

function isTabPayload(p: DragPayload): p is TabPayload {
  return p.kind === "workspace-tab";
}

function isAnyPayload(p: DragPayload): p is DragPayload {
  return p.kind.length > 0;
}

const filePayload = (path = "src/app.ts"): FilePayload => ({
  kind: "workspace-file",
  serverId: "srv-1",
  workspaceId: "ws-1",
  path,
  selection: { kind: "line_range", startLine: 1, endLine: 10 },
});

const tabPayload = (tabId = "tab-1"): TabPayload => ({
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
  it("transitions idle -> pending -> active -> drop with one-shot measurement, typed callbacks, and 0 notifications on steady move", () => {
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
    const droppedCtx: { current: DropContext<FilePayload> | null } = { current: null };

    // Narrowed FilePayload callbacks compile cleanly with zero casts.
    session.registerTarget({
      id: "composer",
      priority: 0,
      disabled: false,
      accepts: isFilePayload,
      getNode: () => node,
      onEnter: (ctx) =>
        log.push(`enter:${ctx.payload.path}:${ctx.localPoint.x},${ctx.localPoint.y}`),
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
    const ends: Array<{ path: string; dropped: boolean }> = [];
    expect(
      session.activate({
        sourceId: "f1",
        payload: filePayload(),
        startX: 10,
        startY: 20,
        renderPreview: (p) => p.path,
        onDragStart: () => log.push("start"),
        onDragEnd: ({ payload, dropped }) => {
          ends.push({ path: payload.path, dropped });
          log.push(`end:${dropped}`);
        },
        cleanup: () => {
          activeCleanups += 1;
        },
      }),
    ).toBe(true);
    expect(pendingCleanups).toBe(1);
    expect(spy.getCount()).toBe(1);
    expect(session.getPreviewSnapshot()?.render()).toBe("src/app.ts");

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
    expect(ends).toEqual([{ path: "src/app.ts", dropped: true }]);
    expect(droppedCtx.current?.localPoint).toEqual({ x: 80, y: 55 });
    expect(droppedCtx.current?.pointer).toEqual({ x: 180, y: 155, dx: 170, dy: 135 });
    expect(overlayActive.at(-1)).toBe(false);
    expect(log).toEqual([
      "start",
      "enter:src/app.ts:50,40",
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

  it("releases pending cleanup on activation without an active cleanup, and cancels cleanly on unmount", () => {
    const spy = createMeasureSpy();
    const session = createDragSession({ measureNode: spy.measureNode });
    const events: string[] = [];
    session.registerTarget({
      id: "composer",
      priority: 0,
      disabled: false,
      accepts: isAnyPayload,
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
      accepts: isAnyPayload,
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
  it("guards update/unregister by token for both targets and scroll containers without clobbering replacements", () => {
    const spy = createMeasureSpy();
    const session = createDragSession({ measureNode: spy.measureNode });
    const drops: string[] = [];

    const targetHandle = session.registerTarget({
      id: "t1",
      priority: 0,
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "t1", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("v1"),
    });
    targetHandle.update({
      id: "t1",
      priority: 1,
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "t1", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("v2"),
    });
    targetHandle.unregister();

    session.activate({ sourceId: "s", payload: filePayload(), startX: 50, startY: 50 });
    expect(session.drop()).toBe(false);
    expect(drops).toEqual([]);

    // Stale target disposer leaves newer same-ID registration intact.
    const oldTarget = session.registerTarget({
      id: "same-id",
      priority: 0,
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "same-id", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("old"),
    });
    session.registerTarget({
      id: "same-id",
      priority: 0,
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "same-id", rect: { x: 0, y: 0, width: 100, height: 100 } }),
      onDrop: () => drops.push("new"),
    });
    oldTarget.unregister();

    session.activate({ sourceId: "s2", payload: filePayload(), startX: 50, startY: 50 });
    expect(session.drop()).toBe(true);
    expect(drops).toEqual(["new"]);

    // Stale scroll container disposer leaves newer same-ID container intact.
    const registry = createDragRegistry({ measureNode: spy.measureNode });
    const scrolled: string[] = [];
    const oldContainer = registry.registerScrollContainer({
      id: "sc-same",
      axis: "vertical",
      edgePx: 40,
      maxSpeedPx: 16,
      disabled: false,
      getNode: () => ({ id: "sc-same", rect: { x: 0, y: 0, width: 200, height: 200 } }),
      getMetrics: () => ({ scrollOffset: 0, viewportSize: 200, contentSize: 400 }),
      scrollTo: () => scrolled.push("old"),
    });
    registry.registerScrollContainer({
      id: "sc-same",
      axis: "vertical",
      edgePx: 40,
      maxSpeedPx: 16,
      disabled: false,
      getNode: () => ({ id: "sc-same", rect: { x: 0, y: 0, width: 200, height: 200 } }),
      getMetrics: () => ({ scrollOffset: 0, viewportSize: 200, contentSize: 400 }),
      scrollTo: () => scrolled.push("new"),
    });
    oldContainer.unregister();
    registry.snapshotForDrag(1, filePayload());
    expect(registry.getSnapshottedScrollContainers()).toHaveLength(1);
    registry.getSnapshottedScrollContainers()[0].registration.scrollTo(10);
    expect(scrolled).toEqual(["new"]);
  });

  it("drops in-flight measurement if target is unregistered before resolution", async () => {
    const deferred = createDeferredMeasure();
    const registry = createDragRegistry({ measureNode: deferred.measureNode });
    const ephemeral = registry.registerTarget({
      id: "ephemeral",
      priority: 0,
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "ephemeral" }),
      onDrop: () => {},
    });
    const pending = registry.snapshotForDrag(1, filePayload());
    ephemeral.unregister();
    deferred.resolve("ephemeral", { rect: { x: 0, y: 0, width: 100, height: 100 }, depth: 1 });
    await pending;
    expect(registry.getSnapshottedTargets()).toHaveLength(0);
  });

  it("ignores stale async snapshot measurements from an earlier drag when a second drag is active", async () => {
    const deferred1 = createDeferredMeasure();
    const deferred2 = createDeferredMeasure();
    let activeMeasure = deferred1.measureNode;
    const registry = createDragRegistry({ measureNode: (node) => activeMeasure(node) });

    registry.registerTarget({
      id: "t-async",
      priority: 0,
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "t-async" }),
      onDrop: () => {},
    });

    const drag1Snap = registry.snapshotForDrag(10, filePayload());
    activeMeasure = deferred2.measureNode;
    const drag2Snap = registry.snapshotForDrag(11, filePayload());

    deferred1.resolve("t-async", { rect: { x: 999, y: 999, width: 50, height: 50 }, depth: 1 });
    await drag1Snap;
    expect(registry.getSnapshottedTargets()).toHaveLength(0);

    deferred2.resolve("t-async", { rect: { x: 10, y: 10, width: 80, height: 80 }, depth: 2 });
    await drag2Snap;
    expect(registry.getSnapshottedTargets().map((t) => t.rect)).toEqual([
      { x: 10, y: 10, width: 80, height: 80 },
    ]);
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
      accepts: isFilePayload,
      getNode: () => ({ id: "composer", rect: { x: 0, y: 0, width: 500, height: 500 }, depth: 2 }),
      onDrop: () => drops.push("composer"),
    });
    session.registerTarget({
      id: "tab-slot",
      priority: 100,
      disabled: false,
      accepts: isTabPayload,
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

  it("breaks overlap by highest priority then deepest tree depth using default measureInWindow hosts", async () => {
    // Uses the real default `measureNodeInWindow` adapter with `measureInWindow` hosts.
    const session = createDragSession();
    const drops: string[] = [];
    const identicalRect: WindowRect = { x: 0, y: 0, width: 400, height: 400 };

    // Register deeper child FIRST with identical rect so neither size nor sequence can favor it.
    session.registerTarget({
      id: "deep-child",
      priority: 0,
      depth: 6,
      disabled: false,
      accepts: isTabPayload,
      getNode: () => createNativeMeasureHost(identicalRect),
      onDrop: () => drops.push("deep-child"),
    });
    session.registerTarget({
      id: "shallow-parent",
      priority: 0,
      depth: 2,
      disabled: false,
      accepts: isTabPayload,
      getNode: () => createNativeMeasureHost(identicalRect),
      onDrop: () => drops.push("shallow-parent"),
    });

    session.activate({ sourceId: "t1", payload: tabPayload(), startX: 100, startY: 100 });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.drop()).toBe(true);
    expect(drops).toEqual(["deep-child"]);

    session.registerTarget({
      id: "high-priority",
      priority: 5,
      depth: 1,
      disabled: false,
      accepts: isTabPayload,
      getNode: () => createNativeMeasureHost(identicalRect),
      onDrop: () => drops.push("high-priority"),
    });
    session.activate({ sourceId: "t2", payload: tabPayload(), startX: 100, startY: 100 });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.drop()).toBe(true);
    expect(drops).toEqual(["deep-child", "high-priority"]);
  });
});

describe("clamped auto-scroll, viewport clipping, and stationary-pointer re-hit-testing", () => {
  it("clips hidden rows, keeps unrelated sibling footers unclipped, and withholds hits until viewport measures", async () => {
    // 1. Sibling footer below a native scroll list is NOT clipped even when list contentSize extends past it.
    const nativeSession = createDragSession();
    const nativeDrops: string[] = [];
    nativeSession.registerScrollContainer({
      id: "list-vp",
      axis: "vertical",
      edgePx: 40,
      maxSpeedPx: 16,
      disabled: true, // Even when auto-scroll is disabled, viewport must still clip child rows!
      getNode: () => createNativeMeasureHost({ x: 0, y: 0, width: 200, height: 100 }),
      getMetrics: () => ({ scrollOffset: 0, viewportSize: 100, contentSize: 500 }),
      scrollTo: () => {},
    });
    nativeSession.registerTarget({
      id: "hidden-child",
      priority: 10,
      scrollContainerId: "list-vp",
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => createNativeMeasureHost({ x: 0, y: 110, width: 200, height: 40 }),
      onDrop: () => nativeDrops.push("hidden-child"),
    });
    nativeSession.registerTarget({
      id: "footer-sibling",
      priority: 0,
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => createNativeMeasureHost({ x: 0, y: 110, width: 200, height: 40 }),
      onDrop: () => nativeDrops.push("footer-sibling"),
    });

    nativeSession.activate({ sourceId: "s", payload: filePayload(), startX: 100, startY: 120 });
    await Promise.resolve();
    await Promise.resolve();
    expect(nativeSession.drop()).toBe(true);
    expect(nativeDrops).toEqual(["footer-sibling"]);

    // 2. If child resolves before its scroll container viewport on async measurement, child is withheld.
    const deferred = createDeferredMeasure();
    const asyncSession = createDragSession({ measureNode: deferred.measureNode });
    const asyncDrops: string[] = [];
    asyncSession.registerScrollContainer({
      id: "vp",
      axis: "vertical",
      edgePx: 40,
      maxSpeedPx: 16,
      disabled: false,
      getNode: () => ({ id: "vp" }),
      getMetrics: () => ({ scrollOffset: 0, viewportSize: 100, contentSize: 300 }),
      scrollTo: () => {},
    });
    asyncSession.registerTarget({
      id: "row",
      priority: 0,
      scrollContainerId: "vp",
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "row" }),
      onDrop: () => asyncDrops.push("row"),
    });
    asyncSession.activate({ sourceId: "s2", payload: filePayload(), startX: 100, startY: 120 });
    deferred.resolve("row", { rect: { x: 0, y: 110, width: 200, height: 40 }, depth: 1 });
    await Promise.resolve();
    // Drop before viewport resolves must NOT hit the hidden row.
    expect(asyncSession.drop()).toBe(false);
    expect(asyncDrops).toEqual([]);
  });

  it("clamps auto-scroll, stops immediately when disabled mid-drag, and re-hit-tests offscreen rows while stationary", () => {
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

    const baseScrollConfig = {
      id: "sc",
      axis: "vertical" as const,
      edgePx: 50,
      maxSpeedPx: 20,
      disabled: false,
      getNode: () => ({ id: "sc", rect: { x: 0, y: 0, width: 240, height: 200 } }),
      getMetrics: () => metrics,
      scrollTo: (next: number) => {
        metrics.scrollOffset = next;
        applied.push(next);
      },
    };
    const scrollHandle = session.registerScrollContainer(baseScrollConfig);

    const events: string[] = [];
    session.registerTarget({
      id: "row-1",
      priority: 0,
      scrollContainerId: "sc",
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "row-1", rect: { x: 0, y: 160, width: 240, height: 40 } }),
      onEnter: () => events.push("enter:row-1"),
      onLeave: () => events.push("leave:row-1"),
      onDrop: () => events.push("drop:row-1"),
    });
    session.registerTarget({
      id: "row-2",
      priority: 0,
      scrollContainerId: "sc",
      disabled: false,
      accepts: isAnyPayload,
      getNode: () => ({ id: "row-2", rect: { x: 0, y: 200, width: 240, height: 60 } }),
      onEnter: () => events.push("enter:row-2"),
      onLeave: () => events.push("leave:row-2"),
      onDrop: () => events.push("drop:row-2"),
    });

    session.activate({
      sourceId: "drag",
      payload: { kind: "sortable-item", groupId: "g", itemId: "0", index: 0 },
      startX: 100,
      startY: 195,
    });
    expect(events).toEqual(["enter:row-1"]);
    expect(clock.pendingCount()).toBe(1);

    clock.stepFrame(16.667);
    expect(applied[0]).toBeCloseTo(18, 0);
    expect(events).toEqual(["enter:row-1", "leave:row-1", "enter:row-2"]);

    // Disabling container mid-drag immediately halts queued frame.
    scrollHandle.update({ ...baseScrollConfig, disabled: true });
    const countBeforeDisable = applied.length;
    clock.stepFrame(16.667);
    expect(applied.length).toBe(countBeforeDisable);
    expect(clock.pendingCount()).toBe(0);

    // Re-enable and run to clamp boundary (maxOffset = 60).
    scrollHandle.update({ ...baseScrollConfig, disabled: false });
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
