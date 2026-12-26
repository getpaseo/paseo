import { describe, expect, it } from "vitest";
import type { DragPayload } from "../types";
import type { TimerHandle } from "./driver/controllers";
import { createNativeDragGroupController } from "./driver/native-drag-group";
import { handleSortableKey, type KeyboardReorderState } from "./keyboard-reorder";
import {
  clearOptimisticHold,
  commitOptimisticReorder,
  createInitialReorderHoldState,
  resolveHeldItems,
} from "./reorder-order-hold";
import { createDragSession, type ActiveDragEvent } from "./session";
import {
  computeDraggedSlotOffset,
  computeInsertionIndicatorOffset,
  computeInsertionSlot,
  computeSiblingDisplacements,
  computeTargetIndex,
  insertionSlotToTargetIndex,
  moveArrayItem,
  type SortableItemRect,
} from "./sortable-math";

describe("sortable-math", () => {
  const variableRows: SortableItemRect[] = [
    { offset: 0, size: 40 },
    { offset: 40, size: 120 },
    { offset: 160, size: 50 },
    { offset: 210, size: 70 },
  ];
  const gappedRows: SortableItemRect[] = [
    { offset: 0, size: 40 },
    { offset: 48, size: 80 },
    { offset: 136, size: 50 },
  ];

  it("computes insertion slots and target indices from pointer vs midpoints across variable sizes", () => {
    expect(
      [-10, 19, 20, 99, 100, 184, 185, 244, 245, 999].map((p) =>
        computeInsertionSlot(p, variableRows),
      ),
    ).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
    expect(computeInsertionSlot(50, [])).toBe(0);
    expect([10, 99, 100, 185, 245].map((p) => computeTargetIndex(p, variableRows, 0))).toEqual([
      0, 0, 1, 2, 3,
    ]);
    expect([260, 186, 184, 99, 19].map((p) => computeTargetIndex(p, variableRows, 3))).toEqual([
      3, 3, 2, 1, 0,
    ]);
    expect([insertionSlotToTargetIndex(0, -1, 4), insertionSlotToTargetIndex(4, -1, 4)]).toEqual([
      0, 3,
    ]);
  });

  it("computes sibling displacements, dragged-slot offsets, indicator offsets, and immutable moves", () => {
    expect(computeSiblingDisplacements(gappedRows, 0, 2)).toEqual([0, -48, -48]);
    expect(computeDraggedSlotOffset(gappedRows, 0, 2)).toBe(146);
    expect(computeSiblingDisplacements(gappedRows, 2, 0)).toEqual([58, 58, 0]);
    expect(computeDraggedSlotOffset(gappedRows, 2, 0)).toBe(-136);
    expect(computeSiblingDisplacements(variableRows, 1, 0)).toEqual([120, 0, 0, 0]);
    expect(computeSiblingDisplacements(variableRows, 1, 2)).toEqual([0, 0, -120, 0]);
    expect(computeSiblingDisplacements(gappedRows, 1, 1)).toEqual([0, 0, 0]);
    expect(computeDraggedSlotOffset(gappedRows, 1, 1)).toBe(0);
    expect([0, 1, 2, 3].map((s) => computeInsertionIndicatorOffset(s, gappedRows))).toEqual([
      0, 44, 132, 186,
    ]);
    expect(computeInsertionIndicatorOffset(0, [])).toBe(0);
    const src = ["a", "b", "c", "d"];
    expect(moveArrayItem(src, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveArrayItem(src, 3, 1)).toEqual(["a", "d", "b", "c"]);
    expect(src).toEqual(["a", "b", "c", "d"]);
  });
});

describe("reorder-order-hold (optimistic hold + Fabric transform-host key-epoch guard)", () => {
  const rows = ["a", "b", "c", "d"].map((id) => ({ id }));
  const keys = ["a", "b", "c", "d"];

  it("holds dropped order until owner commits, bumps moved epochs only, and handles same-slot/rapid/mismatch", () => {
    const initial = createInitialReorderHoldState();
    expect(commitOptimisticReorder(initial, keys, keys, 1, 1)).toBe(initial);

    const s1 = commitOptimisticReorder(initial, keys, keys, 0, 2);
    expect(["a", "b", "c", "d"].map((k) => s1.transformHostKeys.get(k))).toEqual([1, 1, 1, 0]);

    const held = resolveHeldItems(rows, keys, s1.dropped);
    expect([held.holdStillValid, held.items.map((r) => r.id)]).toEqual([
      true,
      ["b", "c", "a", "d"],
    ]);

    const committed = [rows[1], rows[2], rows[0], rows[3]];
    const settled = resolveHeldItems(
      committed,
      committed.map((r) => r.id),
      s1.dropped,
    );
    expect([settled.holdStillValid, settled.items.map((r) => r.id)]).toEqual([
      false,
      ["b", "c", "a", "d"],
    ]);
    expect(clearOptimisticHold(s1).transformHostKeys.get("a")).toBe(1);

    // Rapid second drag before owner commits keeps replaces=owner keys; mismatch releases immediately
    const s2 = commitOptimisticReorder(s1, ["b", "c", "a", "d"], keys, 3, 1);
    expect(s2.dropped).toEqual({ order: ["b", "d", "c", "a"], replaces: keys });
    expect(["b", "d", "c", "a"].map((k) => s2.transformHostKeys.get(k))).toEqual([1, 1, 2, 2]);
    const shrunk = rows.slice(0, 3);
    expect(resolveHeldItems(shrunk, ["a", "b", "c"], s2.dropped).holdStillValid).toBe(false);
    // Dragging back to owner's order clears hold cleanly
    expect(commitOptimisticReorder(s1, ["b", "c", "a", "d"], keys, 2, 0).dropped).toBeNull();
  });
});

describe("keyboard-reorder", () => {
  it("lifts, moves along axis, commits, cancels on Escape, and ignores same-slot commit", () => {
    const step = (
      state: KeyboardReorderState | null,
      key: string,
      axis: "vertical" | "horizontal" = "vertical",
      focusedKey = "a",
      focusedIndex = 0,
    ) => handleSortableKey(state, { key, focusedKey, focusedIndex, count: 3, axis });

    expect(step(null, "ArrowDown")).toEqual({ consumed: false });
    const lifted = step(null, " ");
    expect(lifted.consumed && lifted.next).toEqual({
      activeKey: "a",
      fromIndex: 0,
      targetIndex: 0,
    });
    const top = step(lifted.consumed ? lifted.next : null, "ArrowUp");
    const d1 = step(top.consumed ? top.next : null, "ArrowDown");
    const d2 = step(d1.consumed ? d1.next : null, "ArrowDown");
    const done = step(d2.consumed ? d2.next : null, "Enter");
    expect(done.consumed && done.commit).toEqual({ movedKey: "a", fromIndex: 0, toIndex: 2 });

    const hLift = step(null, "Enter", "horizontal", "t1", 1);
    const hMove = step(hLift.consumed ? hLift.next : null, "ArrowRight", "horizontal", "t1", 1);
    const hCancel = step(hMove.consumed ? hMove.next : null, "Escape", "horizontal", "t1", 1);
    expect(hCancel.consumed && [hCancel.next, hCancel.commit, hCancel.cancelled]).toEqual([
      null,
      undefined,
      true,
    ]);

    const sameLift = step(null, " ", "horizontal", "t1", 1);
    const sameDrop = step(sameLift.consumed ? sameLift.next : null, " ", "horizontal", "t1", 1);
    expect(sameDrop.consumed && [sameDrop.next, sameDrop.commit]).toEqual([null, undefined]);
  });
});

describe("NativeDragGroupController & DragSession active events", () => {
  it("arbitrates multiple rows through one pan controller, enforces handleOnly, and emits move/drop/cancel", () => {
    let now = 0;
    let seq = 0;
    const map = new Map<TimerHandle, { due: number; cb: () => void }>();
    const advance = (ms: number) => {
      now += ms;
      for (const [id, e] of Array.from(map.entries())) {
        if (e.due <= now) {
          map.delete(id);
          e.cb();
        }
      }
    };
    const session = createDragSession();
    const events: ActiveDragEvent[] = [];
    session.subscribeActiveEvents((e) => events.push(e));
    let haptics = 0;
    let scrollLocked = false;
    const group = createNativeDragGroupController(session, {
      setTimer: (cb, ms) => (map.set(++seq, { due: now + ms, cb }), seq),
      clearTimer: (id) => void map.delete(id),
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
    advance(200);
    expect([session.getStatus(), scrollLocked, haptics]).toEqual(["idle", false, 0]);

    group.onSourceTouch(rowA, true, "start", 20, 20);
    group.beginPanTouch(2, 20, 20);
    advance(179);
    expect(session.getStatus()).toBe("idle");
    advance(1);
    expect([session.isDraggingSource(rowA.id), scrollLocked, haptics]).toEqual([true, true, 1]);
    group.move(2, 20, 110);
    group.end(2, true, 20, 110);
    expect([session.getStatus(), scrollLocked]).toEqual(["idle", false]);

    group.beginPanTouch(3, 20, 80);
    group.onSourceTouch(rowB, true, "start", 20, 80);
    advance(180);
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
