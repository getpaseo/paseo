import { describe, expect, it } from "vitest";
import type { DragPayload, DragPayloadMap, DropAccepts, DropContext, WindowRect } from "../types";
import {
  createDragSession,
  type DragSessionClock,
  type DropTargetSpec,
  type MatchedDropHandlers,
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
interface TargetOpts extends Partial<MatchedDropHandlers> {
  accepts?: DropAccepts<keyof DragPayloadMap>;
  disabled?: boolean;
  priority?: number;
  depth?: number;
  scrollContainerIds?: readonly string[];
}
const target = (
  id: string,
  rect: WindowRect | MeasureRectFn,
  o: TargetOpts = {},
): DropTargetSpec => {
  const acc = o.accepts ?? ["workspace-file"];
  const handlers: MatchedDropHandlers = {
    onEnter: o.onEnter,
    onMove: o.onMove,
    onLeave: o.onLeave,
    onDrop: o.onDrop ?? (() => {}),
  };
  return {
    id,
    disabled: o.disabled ?? false,
    priority: o.priority ?? 0,
    depth: o.depth ?? 0,
    scrollContainerIds: o.scrollContainerIds ?? [],
    measure: typeof rect === "function" ? rect : (cb) => cb(rect),
    match: (p) => ((typeof acc === "function" ? acc(p) : acc.includes(p.kind)) ? handlers : null),
  };
};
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
  scrollTo: () => true,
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
  it("transitions idle -> active -> drop/cancel with exact callbacks, localPoint, and dragId ownership", () => {
    const log: string[] = [];
    const s = createDragSession();
    s.registerTarget(
      target("composer", r(100, 200, 300, 150), {
        onEnter: (c: DropContext) => log.push(`enter:${c.localPoint.x},${c.localPoint.y}`),
        onMove: (c: DropContext) => log.push(`move:${c.localPoint.x},${c.localPoint.y}`),
        onLeave: () => log.push("leave"),
        onDrop: (c: DropContext) => log.push(`drop:${c.localPoint.x},${c.localPoint.y}`),
      }),
    );
    expect(s.getStatus()).toBe("idle");
    const onDragEnd = ({ dropped }: { dropped: boolean }) => log.push(`end:${dropped}`);
    const d1 = s.activate({
      sourceId: "f1",
      payload: FILE,
      pointer: { x: 110, y: 210 },
      onDragStart: () => log.push("start"),
      onDragEnd,
    });
    expect([
      s.getStatus(),
      s.isDraggingSource("f1"),
      s.isTargetOver("composer"),
      s.canTargetDrop("composer"),
    ]).toEqual(["active", true, true, true]);
    s.move(d1, 150, 260);
    s.move(999, 0, 0);
    expect([s.drop(999, { x: 0, y: 0 }), s.drop(d1, { x: 150, y: 260 }), log]).toEqual([
      false,
      true,
      ["start", "enter:10,10", "move:10,10", "move:50,60", "drop:50,60", "leave", "end:true"],
    ]);
    log.length = 0;
    const d2 = s.activate({
      sourceId: "f1",
      payload: FILE,
      pointer: { x: 120, y: 220 },
      onDragEnd,
    });
    s.cancel(d2);
    expect([s.getStatus(), log]).toEqual([
      "idle",
      ["enter:20,20", "move:20,20", "leave", "end:false"],
    ]);
  });

  it("filters by match() once and breaks ties by priority then Context depth", () => {
    const drops: string[] = [];
    let calls = 0;
    const s = createDragSession();
    const box = r(0, 0, 200, 200);
    const isFile = (p: DragPayload): p is Extract<DragPayload, { kind: "workspace-file" }> => (
      ++calls, p.kind === "workspace-file"
    );
    s.registerTarget(target("outer", box, { onDrop: () => drops.push("outer") }));
    s.registerTarget(target("tab", box, { accepts: ["workspace-tab"], priority: 10, depth: 2 }));
    s.registerTarget(
      target("inner", box, { accepts: isFile, depth: 1, onDrop: () => drops.push("inner") }),
    );
    const d1 = s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    s.move(d1, 60, 60);
    expect([s.isTargetOver("inner"), calls]).toEqual([true, 1]);
    s.drop(d1);
    expect(calls).toBe(1);
    s.registerTarget(target("prio", box, { priority: 5, onDrop: () => drops.push("prio") }));
    const d2 = s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    s.drop(d2);
    expect(drops).toEqual(["inner", "prio"]);
  });

  it("clips hit-testing and auto-scroll by ancestor viewports without blocking unrelated targets", () => {
    const fake = fakeClock();
    const s = createDragSession({ clock: fake.clock });
    const slowOuter = deferred();
    const childScrolls: number[] = [];
    s.registerContainer(scroller("outer", slowOuter.measure));
    const childTok = s.registerContainer(
      scroller("inner", r(0, 0, 100, 100), {
        parentScrollContainerIds: ["outer"],
        edgePx: 20,
        maxSpeedPx: 10,
        scrollTo: (o) => (childScrolls.push(o), true),
      }),
    );
    s.reportContainerScroll("inner", childTok, { contentSize: 200, viewportSize: 100 });
    s.registerContainer(scroller("collapsed", r(0, 0, 0, 0)));
    s.registerTarget(target("unrelated", r(300, 0)));
    s.registerTarget(
      target("nested", r(0, 0, 100, 200), { scrollContainerIds: ["outer", "inner"] }),
    );
    s.registerTarget(target("collapsed-child", r(0, 0), { scrollContainerIds: ["collapsed"] }));
    const d = s.activate({ sourceId: "s", payload: FILE, pointer: { x: 350, y: 50 } });
    expect(s.isTargetOver("unrelated")).toBe(true);
    s.move(d, 50, 50);
    expect([s.isTargetOver("nested"), s.isTargetOver("collapsed-child")]).toEqual([false, false]);
    slowOuter.resolve(r(0, 0, 100, 50));
    expect(s.isTargetOver("nested")).toBe(true);
    s.move(d, 50, 95);
    expect([s.isTargetOver("nested"), fake.flush(), childScrolls]).toEqual([false, false, []]);
    s.move(d, 50, 45);
    expect([fake.flush(), childScrolls.length > 0]).toEqual([true, true]);
    s.cancel(d);
  });

  it("clamps auto-scroll, shifts rects, ignores stale echoes, and skips non-scrolling refs", () => {
    const fake = fakeClock();
    const s = createDragSession({ clock: fake.clock });
    const scrolled: number[] = [];
    const token = s.registerContainer(
      scroller("list", r(0, 0, 200, 100), {
        edgePx: 40,
        maxSpeedPx: 20,
        scrollTo: (o) => (scrolled.push(o), true),
      }),
    );
    s.reportContainerScroll("list", token, { contentSize: 130, viewportSize: 100 });
    s.registerTarget(target("row", r(0, 110, 200, 30), { scrollContainerIds: ["list"] }));
    const noopTok = s.registerContainer(
      scroller("noop", r(300, 0, 100, 100), { edgePx: 40, maxSpeedPx: 20, scrollTo: () => false }),
    );
    s.reportContainerScroll("noop", noopTok, { contentSize: 200, viewportSize: 100 });
    s.registerTarget(target("noop-row", r(300, 110, 100, 30), { scrollContainerIds: ["noop"] }));
    const d = s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 100 } });
    expect([s.isTargetOver("row"), fake.flush(), scrolled, s.isTargetOver("row")]).toEqual([
      false,
      true,
      [20],
      true,
    ]);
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
    s.move(d, 350, 95);
    fake.flush();
    expect(s.isTargetOver("noop-row")).toBe(false);
    s.cancel(d);
  });

  it("measures mid-drag targets/containers without re-firing onMove on callback refresh", () => {
    const s = createDragSession();
    const split = deferred();
    const lateList = deferred();
    let dropped = false;
    let moves = 0;
    const disabledSpec = target("later", r(200, 0), { accepts: ["workspace-tab"], disabled: true });
    const disabledToken = s.registerTarget(disabledSpec);
    const d = s.activate({ sourceId: "tab", payload: TAB, pointer: { x: 50, y: 50 } });
    expect(s.canTargetDrop("later")).toBe(false);
    const mkSplit = () =>
      target("split", split.measure, {
        accepts: ["workspace-tab"],
        priority: 1,
        scrollContainerIds: ["late-list"],
        onMove: () => void (moves += 1),
        onDrop: () => void (dropped = true),
      });
    const splitTok = s.registerTarget(mkSplit());
    split.resolve(r(0, 0));
    expect(s.isTargetOver("split")).toBe(false);
    s.registerContainer(scroller("late-list", lateList.measure));
    lateList.resolve(r(0, 0));
    expect([s.isTargetOver("split"), moves]).toEqual([true, 1]);
    s.updateTarget("split", splitTok, mkSplit());
    expect(moves).toBe(1);
    s.updateTarget("later", disabledToken, { ...disabledSpec, disabled: false });
    s.move(d, 250, 50);
    expect(s.isTargetOver("later")).toBe(true);
    s.move(d, 50, 50);
    expect([s.drop(d), dropped]).toEqual([true, true]);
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
    const d1 = s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    expect([
      s.updateTarget("a", tA1, target("a", r(0, 0), { disabled: true })),
      s.unregisterTarget("a", tA1),
      s.isTargetOver("a"),
    ]).toEqual([false, false, true]);
    expect([s.drop(d1, { x: 250, y: 50 }), log]).toEqual([true, ["a2-in", "a2-out", "b-drop"]]);
    const d2 = s.activate({ sourceId: "s", payload: FILE, pointer: { x: 50, y: 50 } });
    expect([s.unregisterTarget("a", tA2), s.isTargetOver("a")]).toEqual([true, false]);
    s.cancel(d2);
  });
});
