import { describe, expect, it } from "vitest";
import type { DragPayload, WindowRect } from "../types";
import {
  createDragSession,
  type DragSessionClock,
  type DropTargetSpec,
  type MeasureRectFn,
  type ScrollContainerSpec,
} from "./session";

const FILE: DragPayload = {
  kind: "workspace-file",
  serverId: "srv-1",
  workspaceId: "ws-1",
  path: "src/index.ts",
  selection: { kind: "whole_file" },
};
const TAB: DragPayload = { kind: "workspace-tab", paneId: "pane-1", tabId: "tab-1" };
const r = (x: number, y: number, width = 100, height = 100): WindowRect => ({
  x,
  y,
  width,
  height,
});
const deferred = () => {
  const q: Array<(rect: WindowRect | null) => void> = [];
  return {
    measure: ((cb) => void q.push(cb)) as MeasureRectFn,
    resolve: (rect: WindowRect | null) => q.splice(0).forEach((cb) => cb(rect)),
  };
};
const target = (
  id: string,
  rect: WindowRect | MeasureRectFn,
  over?: Partial<DropTargetSpec>,
): DropTargetSpec => ({
  id,
  accepts: ["workspace-file"],
  disabled: false,
  priority: 0,
  depth: 0,
  scrollContainerIds: [],
  measure: typeof rect === "function" ? rect : (cb) => cb(rect),
  onDrop: () => {},
  ...over,
});
const scroller = (
  id: string,
  rect: WindowRect | MeasureRectFn,
  over?: Partial<ScrollContainerSpec>,
): ScrollContainerSpec => ({
  id,
  axis: "vertical",
  disabled: false,
  parentScrollContainerIds: [],
  measure: typeof rect === "function" ? rect : (cb) => cb(rect),
  scrollTo: () => {},
  ...over,
});
function fakeClock(nowMs = 1_000) {
  let next = 0;
  const frames = new Map<number, () => void>();
  const clock: DragSessionClock = {
    now: () => nowMs,
    requestFrame: (cb) => (frames.set(++next, cb), next),
    cancelFrame: (id) => void frames.delete(id),
  };
  return {
    clock,
    advance: (ms: number) => void (nowMs += ms),
    flush: () => {
      const item = frames.entries().next();
      if (item.done) return false;
      frames.delete(item.value[0]);
      item.value[1]();
      return true;
    },
  };
}

describe("DragSession", () => {
  it("transitions idle -> active -> drop/cancel with exact callbacks and localPoint", () => {
    const log: string[] = [];
    const s = createDragSession();
    s.registerTarget(
      target("composer", r(100, 200, 300, 150), {
        onEnter: (c) => log.push(`enter:${c.localPoint.x},${c.localPoint.y}`),
        onMove: (c) => log.push(`move:${c.localPoint.x},${c.localPoint.y}`),
        onLeave: () => log.push("leave"),
        onDrop: (c) => log.push(`drop:${c.localPoint.x},${c.localPoint.y}`),
      }),
    );
    expect(s.getStatus()).toBe("idle");
    const onDragStart = () => log.push("start");
    const onDragEnd = ({ dropped }: { dropped: boolean }) => log.push(`end:${dropped}`);
    s.activate({
      sourceId: "f1",
      payload: FILE,
      pointer: { x: 110, y: 210 },
      onDragStart,
      onDragEnd,
    });
    expect([
      s.getStatus(),
      s.isDraggingSource("f1"),
      s.isTargetOver("composer"),
      s.canTargetDrop("composer"),
    ]).toEqual(["active", true, true, true]);
    s.move(150, 260);
    expect([s.drop({ x: 150, y: 260 }), log]).toEqual([
      true,
      ["start", "enter:10,10", "move:10,10", "move:50,60", "drop:50,60", "leave", "end:true"],
    ]);
    log.length = 0;
    s.activate({ sourceId: "f1", payload: FILE, pointer: { x: 120, y: 220 }, onDragEnd });
    s.cancel();
    expect([s.getStatus(), log]).toEqual([
      "idle",
      ["enter:20,20", "move:20,20", "leave", "end:false"],
    ]);
  });

  it("filters by accepts() and breaks ties by priority then Context depth", () => {
    const drops: string[] = [];
    const s = createDragSession();
    const box = r(0, 0, 200, 200);
    const isFile = (p: DragPayload): p is Extract<DragPayload, { kind: "workspace-file" }> =>
      p.kind === "workspace-file";
    s.registerTarget(target("outer", box, { onDrop: () => drops.push("outer") }));
    s.registerTarget(target("tab", box, { accepts: ["workspace-tab"], priority: 10, depth: 2 }));
    s.registerTarget(
      target("inner", box, { accepts: isFile, depth: 1, onDrop: () => drops.push("inner") }),
    );
    s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    expect(s.isTargetOver("inner")).toBe(true);
    s.drop();
    s.registerTarget(target("prio", box, { priority: 5, onDrop: () => drops.push("prio") }));
    s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    s.drop();
    expect(drops).toEqual(["inner", "prio"]);
  });

  it("clips by nested and collapsed scroll containers without blocking unrelated targets", () => {
    const s = createDragSession();
    const slowOuter = deferred();
    s.registerContainer(scroller("outer", slowOuter.measure));
    s.registerContainer(scroller("inner", r(0, 0), { parentScrollContainerIds: ["outer"] }));
    s.registerContainer(scroller("collapsed", r(0, 0, 0, 0)));
    s.registerTarget(target("unrelated", r(300, 0)));
    s.registerTarget(
      target("nested", r(0, 0, 100, 200), { scrollContainerIds: ["outer", "inner"] }),
    );
    s.registerTarget(target("collapsed-child", r(0, 0), { scrollContainerIds: ["collapsed"] }));
    s.activate({ sourceId: "s", payload: FILE, pointer: { x: 350, y: 50 } });
    expect(s.isTargetOver("unrelated")).toBe(true);
    s.move(50, 50);
    expect([s.isTargetOver("nested"), s.isTargetOver("collapsed-child")]).toEqual([false, false]);
    slowOuter.resolve(r(0, 0, 100, 80));
    expect(s.isTargetOver("nested")).toBe(true);
    s.move(50, 90);
    expect(s.isTargetOver("nested")).toBe(false);
    s.cancel();
  });

  it("clamps auto-scroll, shifts rects for stationary re-hit-testing, and ignores stale echoes", () => {
    const fake = fakeClock();
    const s = createDragSession({ clock: fake.clock });
    const scrolled: number[] = [];
    const token = s.registerContainer(
      scroller("list", r(0, 0, 200, 100), {
        edgePx: 40,
        maxSpeedPx: 20,
        scrollTo: (o) => scrolled.push(o),
      }),
    );
    s.reportContainerScroll("list", token, { contentSize: 130, viewportSize: 100 });
    s.registerTarget(target("row", r(0, 110, 200, 30), { scrollContainerIds: ["list"] }));
    s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 100 } });
    expect(s.isTargetOver("row")).toBe(false);
    expect([fake.flush(), scrolled, s.isTargetOver("row")]).toEqual([true, [20], true]);
    fake.advance(16);
    s.reportContainerScroll("list", token, { offset: 0 });
    s.reportContainerScroll("list", token, { offset: 10 });
    expect([s.isTargetOver("row"), fake.flush(), scrolled, fake.flush()]).toEqual([
      true,
      true,
      [20, 30],
      false,
    ]);
    fake.advance(300);
    s.reportContainerScroll("list", token, { offset: 0 });
    expect(s.isTargetOver("row")).toBe(false);
    s.cancel();
  });

  it("measures mid-drag mounted/enabled targets and mid-drag mounted containers", () => {
    const s = createDragSession();
    const split = deferred();
    const lateList = deferred();
    let dropped = false;
    const disabledSpec = target("later", r(200, 0), { accepts: ["workspace-tab"], disabled: true });
    const disabledToken = s.registerTarget(disabledSpec);
    s.activate({ sourceId: "tab", payload: TAB, pointer: { x: 50, y: 50 } });
    expect(s.canTargetDrop("later")).toBe(false);
    s.registerTarget(
      target("split", split.measure, {
        accepts: ["workspace-tab"],
        priority: 1,
        scrollContainerIds: ["late-list"],
        onDrop: () => void (dropped = true),
      }),
    );
    split.resolve(r(0, 0));
    expect(s.isTargetOver("split")).toBe(false);
    s.registerContainer(scroller("late-list", lateList.measure));
    lateList.resolve(r(0, 0));
    expect(s.isTargetOver("split")).toBe(true);
    s.updateTarget("later", disabledToken, { ...disabledSpec, disabled: false });
    s.move(250, 50);
    expect(s.isTargetOver("later")).toBe(true);
    s.move(50, 50);
    expect([s.drop(), dropped]).toEqual([true, true]);
  });

  it("enforces token-safe update/unregister and calls onLeave only on previousHovered", () => {
    const log: string[] = [];
    const s = createDragSession();
    const tA1 = s.registerTarget(
      target("a", r(0, 0), { onEnter: () => log.push("a1-in"), onLeave: () => log.push("a1-out") }),
    );
    const tA2 = s.registerTarget(
      target("a", r(0, 0), { onEnter: () => log.push("a2-in"), onLeave: () => log.push("a2-out") }),
    );
    s.registerTarget(
      target("b", r(200, 0), {
        onLeave: () => log.push("b-out"),
        onDrop: () => log.push("b-drop"),
      }),
    );
    s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    expect([
      s.updateTarget("a", tA1, target("a", r(0, 0), { disabled: true })),
      s.unregisterTarget("a", tA1),
      s.isTargetOver("a"),
    ]).toEqual([false, false, true]);
    expect([s.drop({ x: 250, y: 50 }), log]).toEqual([true, ["a2-in", "a2-out", "b-drop"]]);
    s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    expect([s.unregisterTarget("a", tA2), s.isTargetOver("a")]).toEqual([true, false]);
    s.cancel();
  });
});
