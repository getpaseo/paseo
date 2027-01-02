import { describe, expect, it } from "vitest";
import type { DragPayload, DropContext, WindowRect } from "../types";
import { createKeyboardReorderController } from "./keyboard-reorder";
import {
  commitReorderHold,
  createReorderHoldState,
  expireReorderHold,
  moveItem,
  resolveReorderHold,
} from "./reorder-order-hold";
import { createDragSession } from "./session";
import { createSortableController, type DisplacementCell } from "./sortable-controller";
import {
  computeIndicatorOffset,
  computeInsertionIndex,
  computeSiblingDisplacements,
  computeTargetIndex,
  sortableSourceId,
  type SortableItemSlot,
} from "./sortable-math";

const mkCtx = (
  payload: DragPayload,
  x: number,
  y: number,
  targetRect: WindowRect,
): DropContext<Extract<DragPayload, { kind: "sortable-item" }>> => ({
  payload: payload as Extract<DragPayload, { kind: "sortable-item" }>,
  pointer: { x, y, dx: 0, dy: 0 },
  targetRect,
  localPoint: { x: x - targetRect.x, y: y - targetRect.y },
});

describe("sortable-math", () => {
  it("builds deterministic unique source IDs via sortableSourceId", () => {
    expect(sortableSourceId("list-a", "row-1")).toBe("sortable:list-a:row-1");
    expect(sortableSourceId("list-a", "row-1")).not.toBe(sortableSourceId("list-b", "row-1"));
  });

  it("computes target index, insertion index, and displacements for variable-height gapped vertical items", () => {
    // A: 0..40 (mid 20), gap 10, B: 50..130 (mid 90), gap 10, C: 140..180 (mid 160)
    const slots: SortableItemSlot[] = [
      { key: "a", index: 0, start: 0, size: 40 },
      { key: "b", index: 1, start: 50, size: 80 },
      { key: "c", index: 2, start: 140, size: 40 },
    ];

    expect(computeInsertionIndex(15, slots)).toBe(0);
    expect(computeInsertionIndex(60, slots)).toBe(1);
    expect(computeInsertionIndex(95, slots)).toBe(2);
    expect(computeInsertionIndex(165, slots)).toBe(3);

    // Dragging A (index 0) downward across B (tall) and C
    expect(computeTargetIndex(60, slots, 0)).toBe(0);
    expect(computeTargetIndex(90, slots, 0)).toBe(1);
    expect(computeTargetIndex(160, slots, 0)).toBe(2);

    // Dragging C (index 2) upward across B (tall) and A
    expect(computeTargetIndex(100, slots, 2)).toBe(2);
    expect(computeTargetIndex(89, slots, 2)).toBe(1);
    expect(computeTargetIndex(19, slots, 2)).toBe(0);

    // Displacements when A (size 40 + gap 10 = stride 50) moves 0 -> 2
    const forward = computeSiblingDisplacements(slots, 0, 2);
    expect(forward.get("a")).toBe(0);
    expect(forward.get("b")).toBe(-50);
    expect(forward.get("c")).toBe(-50);

    // Displacements when C (size 40 + gap 10 = stride 50) moves 2 -> 0
    const backward = computeSiblingDisplacements(slots, 2, 0);
    expect(backward.get("a")).toBe(50);
    expect(backward.get("b")).toBe(50);
    expect(backward.get("c")).toBe(0);

    // With includeActive (keyboard displacement), active row moves into exact vacated slot
    const keyboardForward = computeSiblingDisplacements(slots, 0, 1, { includeActive: true });
    expect(keyboardForward.get("b")).toBe(-50);
    expect(keyboardForward.get("a")).toBe(90); // 130 - 40 -> lands at 90..130 after B(0..80) + gap 10
    expect(keyboardForward.get("c")).toBe(0);

    const keyboardBackward = computeSiblingDisplacements(slots, 2, 0, { includeActive: true });
    expect(keyboardBackward.get("c")).toBe(-140); // lands at 0..40
    expect(keyboardBackward.get("a")).toBe(50); // lands at 50..90
    expect(keyboardBackward.get("b")).toBe(50); // lands at 100..180

    // Same-slot produces all zeros
    const same = computeSiblingDisplacements(slots, 1, 1);
    expect([...same.values()]).toEqual([0, 0, 0]);
  });

  it("computes horizontal variable-width slots and insertion indicator offsets with gaps", () => {
    // Tab 0: 0..80 (mid 40), gap 8, Tab 1: 88..208 (mid 148), gap 8, Tab 2: 216..276 (mid 246)
    const slots: SortableItemSlot[] = [
      { key: "t1", index: 0, start: 0, size: 80 },
      { key: "t2", index: 1, start: 88, size: 120 },
      { key: "t3", index: 2, start: 216, size: 60 },
    ];

    expect(computeTargetIndex(150, slots, 0)).toBe(1);
    expect(computeTargetIndex(250, slots, 0)).toBe(2);
    expect(computeIndicatorOffset(slots, 0)).toBe(0);
    expect(computeIndicatorOffset(slots, 1)).toBe(84); // midpoint of gap 80..88
    expect(computeIndicatorOffset(slots, 2)).toBe(212); // midpoint of gap 208..216
    expect(computeIndicatorOffset(slots, 3)).toBe(276);

    // Moving wide t2 (120 + 8 = 128) right from 1 -> 2 shifts t3 left by -128
    const moveWide = computeSiblingDisplacements(slots, 1, 2);
    expect(moveWide.get("t1")).toBe(0);
    expect(moveWide.get("t2")).toBe(0);
    expect(moveWide.get("t3")).toBe(-128);
  });

  it("uses dragged item leading/trailing bounds so bordered rows and header-handle cards swap at halfway regardless of grab offset", () => {
    // Two 61px rows (e.g. 1px top border + 60px inner row): grabbing row 1 at +31px (0.5px below
    // midpoint) and dragging up 61px places its top edge at 0 (past row 0 midpoint 30.5).
    const borderedRows: SortableItemSlot[] = [
      { key: "r0", index: 0, start: 0, size: 61 },
      { key: "r1", index: 1, start: 61, size: 61 },
    ];
    expect(computeTargetIndex(31, borderedRows, 1, { start: 0, end: 61 })).toBe(0);
    expect(computeTargetIndex(82, borderedRows, 1, { start: 51, end: 112 })).toBe(1);

    // Tall 150px card grabbed near its top header (+20px) dragged down halfway (+75px) over a
    // 150px sibling swaps cleanly even though the pointer (95) has not reached the sibling midpoint (225).
    const tallCards: SortableItemSlot[] = [
      { key: "c0", index: 0, start: 0, size: 150 },
      { key: "c1", index: 1, start: 150, size: 150 },
    ];
    expect(computeTargetIndex(95, tallCards, 0, { start: 75, end: 225 })).toBe(1);
    expect(computeTargetIndex(94, tallCards, 0, { start: 74, end: 224 })).toBe(0);
  });
});

describe("reorder-order-hold", () => {
  interface Row {
    id: string;
    label: string;
  }
  const keyOf = (r: Row) => r.id;

  it("holds dropped order across fresh owner updates until owner key order changes, and bumps epochs only when required", () => {
    const initial: Row[] = [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
      { id: "c", label: "C" },
      { id: "d", label: "D" },
    ];
    const startKeys = initial.map(keyOf);

    expect(moveItem(initial, 0, 2).map(keyOf)).toEqual(["b", "c", "a", "d"]);

    // Fabric mode (requiresEpochReset = true): only moved rows (a, b, c) bump epoch, not d
    const committed = commitReorderHold({
      state: createReorderHoldState(),
      ownerData: initial,
      ownerKeys: startKeys,
      displayedData: initial,
      displayedKeys: startKeys,
      dragStartKeys: startKeys,
      movedKey: "a",
      fromIndex: 0,
      toIndex: 2,
      requiresEpochReset: true,
    });
    expect(committed.committed).toBe(true);
    if (!committed.committed) throw new Error("Expected commit");
    expect(committed.nextData.map(keyOf)).toEqual(["b", "c", "a", "d"]);
    expect(committed.state.transformEpochs).toEqual({ a: 1, b: 1, c: 1 });
    expect(committed.state.transformEpochs.d).toBeUndefined();

    // Non-Fabric mode (requiresEpochReset = false): no transform epochs bumped
    const webCommitted = commitReorderHold({
      state: createReorderHoldState(),
      ownerData: initial,
      ownerKeys: startKeys,
      displayedData: initial,
      displayedKeys: startKeys,
      dragStartKeys: startKeys,
      movedKey: "a",
      fromIndex: 0,
      toIndex: 2,
      requiresEpochReset: false,
    });
    expect(webCommitted.committed).toBe(true);
    if (!webCommitted.committed) throw new Error("Expected commit");
    expect(webCommitted.state.transformEpochs).toEqual({});

    // Owner updates labels before key order changes -> fresh item labels shown in held order
    const relabeled = initial.map((r) => ({ id: r.id, label: `${r.label}*` }));
    const stillHeld = resolveReorderHold(relabeled, relabeled.map(keyOf), committed.state);
    expect(stillHeld.released).toBe(false);
    expect(stillHeld.items.map((r) => `${r.id}:${r.label}`)).toEqual([
      "b:B*",
      "c:C*",
      "a:A*",
      "d:D*",
    ]);

    // Owner finally commits the new order -> hold releases cleanly
    const ownerCommitted = moveItem(relabeled, 0, 2);
    const released = resolveReorderHold(ownerCommitted, ownerCommitted.map(keyOf), committed.state);
    expect(released.released).toBe(true);
    expect(released.state.held).toBeNull();
    expect(released.items.map(keyOf)).toEqual(["b", "c", "a", "d"]);
  });

  it("recovers cleanly on hold timeout if owner never updates data", () => {
    const initial = [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ];
    const keys = ["a", "b"];
    const committed = commitReorderHold({
      state: createReorderHoldState(),
      ownerData: initial,
      ownerKeys: keys,
      displayedData: initial,
      displayedKeys: keys,
      dragStartKeys: keys,
      movedKey: "a",
      fromIndex: 0,
      toIndex: 1,
      requiresEpochReset: true,
    });
    expect(committed.committed).toBe(true);
    if (!committed.committed) throw new Error("Expected commit");
    const holdId = committed.state.held?.holdId ?? -1;

    // Stale holdId does nothing
    const ignored = expireReorderHold(committed.state, holdId + 99, true);
    expect(ignored.held).not.toBeNull();

    // Matching holdId expires the hold and bumps epochs on Fabric for snap-back rows
    const expired = expireReorderHold(committed.state, holdId, true);
    expect(expired.held).toBeNull();
    expect(expired.transformEpochs).toEqual({ a: 2, b: 2 });

    const resolved = resolveReorderHold(initial, keys, expired);
    expect(resolved.items.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("rejects stale-data commits and ignores same-slot drops", () => {
    const start = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const mutated = [{ id: "a" }, { id: "c" }, { id: "d" }];

    // Stale data: keys changed underneath an in-flight drag
    const stale = commitReorderHold({
      state: createReorderHoldState(),
      ownerData: mutated,
      ownerKeys: ["a", "c", "d"],
      displayedData: mutated,
      displayedKeys: ["a", "c", "d"],
      dragStartKeys: ["a", "b", "c"],
      movedKey: "a",
      fromIndex: 0,
      toIndex: 2,
      requiresEpochReset: true,
    });
    expect(stale.committed).toBe(false);
    expect(stale.state.held).toBeNull();
    expect(stale.state.transformEpochs).toEqual({});

    // Same-slot drop: no-op
    const sameSlot = commitReorderHold({
      state: createReorderHoldState(),
      ownerData: start,
      ownerKeys: ["a", "b", "c"],
      displayedData: start,
      displayedKeys: ["a", "b", "c"],
      dragStartKeys: ["a", "b", "c"],
      movedKey: "b",
      fromIndex: 1,
      toIndex: 1,
      requiresEpochReset: true,
    });
    expect(sameSlot.committed).toBe(false);
    expect(sameSlot.state.held).toBeNull();
    expect(sameSlot.state.transformEpochs).toEqual({});
  });
});

describe("keyboard-reorder", () => {
  function keyEvent(key: string) {
    let prevented = false;
    return {
      event: {
        key,
        preventDefault: () => {
          prevented = true;
        },
      },
      wasPrevented: () => prevented,
    };
  }

  it("supports Space/Enter lift & drop, vertical ArrowUp/Down, horizontal ArrowLeft/Right, Escape cancel, disabled cancel, and stale-order cancel on mid-lift insertions", () => {
    const commits: Array<{ key: string; from: number; to: number; liftKeys: readonly string[] }> =
      [];
    const moves: Array<{ key: string | null; from: number; to: number }> = [];
    const ctrl = createKeyboardReorderController({
      keys: ["a", "b", "c"],
      axis: "vertical",
      disabled: false,
      onMovePreview: (activeKey, fromIndex, toIndex) => {
        moves.push({ key: activeKey, from: fromIndex, to: toIndex });
      },
      onCommit: (key, from, to, liftKeys) => {
        commits.push({ key, from, to, liftKeys });
      },
    });

    // Space lifts item "a" at index 0
    const lift = keyEvent(" ");
    expect(ctrl.handleKeyDown("a", lift.event)).toBe(true);
    expect(lift.wasPrevented()).toBe(true);
    expect(ctrl.getState().activeKey).toBe("a");
    expect(ctrl.getState().announcement).toContain("1 of 3");

    // ArrowRight ignored in vertical mode
    const wrongAxis = keyEvent("ArrowRight");
    expect(ctrl.handleKeyDown("a", wrongAxis.event)).toBe(false);

    // ArrowDown moves 0 -> 1 -> 2
    const down1 = keyEvent("ArrowDown");
    expect(ctrl.handleKeyDown("a", down1.event)).toBe(true);
    expect(ctrl.getState().currentIndex).toBe(1);
    expect(ctrl.getState().announcement).toContain("2 of 3");

    const down2 = keyEvent("ArrowDown");
    expect(ctrl.handleKeyDown("a", down2.event)).toBe(true);
    expect(ctrl.getState().currentIndex).toBe(2);

    // Enter drops and commits (0 -> 2) with exact liftKeys snapshot
    const drop = keyEvent("Enter");
    expect(ctrl.handleKeyDown("a", drop.event)).toBe(true);
    expect(commits).toEqual([{ key: "a", from: 0, to: 2, liftKeys: ["a", "b", "c"] }]);
    expect(ctrl.getState().activeKey).toBeNull();
    expect(ctrl.getState().announcement).toContain("3 of 3");

    // Horizontal mode: lift with Enter, move with ArrowLeft/Right, cancel with Escape
    ctrl.syncList({ keys: ["b", "c", "a"], axis: "horizontal", disabled: false });
    expect(ctrl.handleKeyDown("a", keyEvent("Enter").event)).toBe(true);
    expect(ctrl.handleKeyDown("a", keyEvent("ArrowLeft").event)).toBe(true);
    expect(ctrl.getState().currentIndex).toBe(1);
    expect(ctrl.handleKeyDown("a", keyEvent("Escape").event)).toBe(true);
    expect(ctrl.getState().activeKey).toBeNull();
    expect(commits).toHaveLength(1);
    expect(ctrl.getState().announcement.toLowerCase()).toContain("cancel");

    // Mid-lift insertion after lifted item ("a" in [a, b, c] -> [a, x, b, c]) cancels cleanly
    ctrl.syncList({ keys: ["a", "b", "c"], axis: "vertical", disabled: false });
    expect(ctrl.handleKeyDown("a", keyEvent(" ").event)).toBe(true);
    expect(ctrl.handleKeyDown("a", keyEvent("ArrowDown").event)).toBe(true);
    ctrl.syncList({ keys: ["a", "x", "b", "c"], axis: "vertical", disabled: false });
    expect(ctrl.getState().activeKey).toBeNull();
    expect(ctrl.getState().announcement.toLowerCase()).toContain("cancel");
    expect(moves.at(-1)).toEqual({ key: null, from: -1, to: -1 });
    expect(commits).toHaveLength(1);

    // Mid-lift prepend shifting lifted item's own index ([a, b, c] -> [x, a, b, c]) cancels cleanly
    ctrl.syncList({ keys: ["a", "b", "c"], axis: "vertical", disabled: false });
    expect(ctrl.handleKeyDown("a", keyEvent(" ").event)).toBe(true);
    expect(ctrl.handleKeyDown("a", keyEvent("ArrowDown").event)).toBe(true);
    ctrl.syncList({ keys: ["x", "a", "b", "c"], axis: "vertical", disabled: false });
    expect(ctrl.getState().activeKey).toBeNull();
    expect(ctrl.getState().announcement.toLowerCase()).toContain("cancel");
    expect(commits).toHaveLength(1);

    // Disabling the list mid-lift cancels cleanly without committing
    ctrl.syncList({ keys: ["b", "c", "a"], axis: "horizontal", disabled: false });
    expect(ctrl.handleKeyDown("b", keyEvent(" ").event)).toBe(true);
    expect(ctrl.handleKeyDown("b", keyEvent("ArrowRight").event)).toBe(true);
    expect(ctrl.getState().activeKey).toBe("b");
    ctrl.syncList({ keys: ["b", "c", "a"], axis: "horizontal", disabled: true });
    expect(ctrl.getState().activeKey).toBeNull();
    expect(commits).toHaveLength(1);
    expect(moves.at(-1)).toEqual({ key: null, from: -1, to: -1 });
  });
});

describe("sortable-controller: async preview anchoring & scroll-shifted listRect race safety", () => {
  function setupController(axis: "vertical" | "horizontal" = "vertical") {
    const session = createDragSession();
    const reorders: Array<{ key: string; from: number; to: number }> = [];
    const offsets: Record<string, DisplacementCell> = {
      a: { value: 0 },
      b: { value: 0 },
      c: { value: 0 },
    };
    const ctrl = createSortableController({
      listId: "L1",
      session,
      axis,
      feedback: "displace",
      keys: ["a", "b", "c"],
      disabled: false,
      writeDisplacement: (cell, value) => {
        cell.value = value;
      },
      onCommitReorder: (key, from, to) => {
        reorders.push({ key, from, to });
      },
    });
    ctrl.registerRowOffset("a", offsets.a);
    ctrl.registerRowOffset("b", offsets.b);
    ctrl.registerRowOffset("c", offsets.c);
    ctrl.reportRowLayout("a", { x: 0, y: 0, width: 200, height: 40 });
    ctrl.reportRowLayout("b", { x: 0, y: 40, width: 200, height: 40 });
    ctrl.reportRowLayout("c", { x: 0, y: 80, width: 200, height: 40 });
    return { session, ctrl, offsets, reorders };
  }

  it("anchors default preview cleanly when async measureViewNode resolves, and recomputes fresh on Drag 2 after scroll/reorder", () => {
    const { session, ctrl } = setupController("vertical");
    const anchors: Array<ReturnType<typeof ctrl.getPreviewAnchor>> = [];
    const unsub = ctrl.subscribePreviewAnchor(() => anchors.push(ctrl.getPreviewAnchor()));

    // Drag 1: activate in session at pointer (35, 115) while list sits at y=100
    const payload1: DragPayload = { kind: "sortable-item", groupId: "L1", itemId: "a", index: 0 };
    const dragId1 = session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload: payload1,
      axis: "vertical",
      pointer: { x: 35, y: 115 },
    });
    const seq1 = ctrl.beginDrag("a", 0);
    // Before async measureInWindow resolves, anchor is not ready (never stale!)
    expect(ctrl.getPreviewAnchor()).toBeNull();

    // Async measureInWindow resolves with live listRect { x: 10, y: 100, width: 200, height: 120 }
    ctrl.applyMeasuredListRect(seq1, { x: 10, y: 100, width: 200, height: 120 });
    expect(ctrl.getPreviewAnchor()).toEqual({
      width: 200,
      height: 40,
      offsetX: -25, // (10 + 0) - 35
      offsetY: -15, // (100 + 0) - 115
    });
    expect(anchors).toHaveLength(1);
    session.cancel(dragId1);
    ctrl.handleDragEnd(false);
    expect(ctrl.getPreviewAnchor()).toBeNull();

    // Simulate reorder ([b, a, c]) + scroll down by 60px (list now at y=40, a now at y=40)
    ctrl.syncProps({
      axis: "vertical",
      feedback: "displace",
      keys: ["b", "a", "c"],
      disabled: false,
    });
    ctrl.reportRowLayout("b", { x: 0, y: 0, width: 200, height: 40 });
    ctrl.reportRowLayout("a", { x: 0, y: 40, width: 200, height: 40 });
    ctrl.reportRowLayout("c", { x: 0, y: 80, width: 200, height: 40 });

    // Drag 2: grab "a" (now at window y = 40 + 40 = 80) at pointer (30, 95)
    const payload2: DragPayload = { kind: "sortable-item", groupId: "L1", itemId: "a", index: 1 };
    const dragId2 = session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload: payload2,
      axis: "vertical",
      pointer: { x: 30, y: 95 },
    });
    const seq2 = ctrl.beginDrag("a", 1);
    // Must not reuse Drag 1's anchor!
    expect(ctrl.getPreviewAnchor()).toBeNull();
    // Stale seq1 measurement must be ignored!
    ctrl.applyMeasuredListRect(seq1, { x: 10, y: 100, width: 200, height: 120 });
    expect(ctrl.getPreviewAnchor()).toBeNull();

    // Fresh async listRect resolves at scrolled y=40
    ctrl.applyMeasuredListRect(seq2, { x: 10, y: 40, width: 200, height: 120 });
    expect(ctrl.getPreviewAnchor()).toEqual({
      width: 200,
      height: 40,
      offsetX: -20, // (10 + 0) - 30
      offsetY: -15, // (40 + 40) - 95
    });

    session.cancel(dragId2);
    ctrl.handleDragEnd(false);
    unsub();
  });

  it("never lets a late async snapshotRects callback overwrite a live scroll-shifted listRect", () => {
    const { session, ctrl, offsets, reorders } = setupController("vertical");
    const payload: DragPayload = { kind: "sortable-item", groupId: "L1", itemId: "a", index: 0 };
    const dragId = session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload,
      axis: "vertical",
      pointer: { x: 50, y: 120 },
    });
    const seq = ctrl.beginDrag("a", 0);

    // Live onMove arrives with a scroll-shifted listRect (scrolled down 60px -> y moved from 100 to 40)
    // Pointer at y=150 -> localY = 150 - 40 = 110 -> past row c midpoint (100) -> targetIndex = 2
    ctrl.updateFromDropContext(mkCtx(payload, 50, 150, { x: 10, y: 40, width: 200, height: 120 }));
    expect([offsets.b.value, offsets.c.value]).toEqual([-40, -40]);

    // Late async snapshotRects callback from pre-scroll (y=100) arrives AFTER the scroll shift
    ctrl.applyMeasuredListRect(seq, { x: 10, y: 100, width: 200, height: 120 });

    // If listRect had been overwritten back to y=100, localY at y=150 would have shrunk to 50 (index 0)
    // Verify the live scroll-shifted listRect (y=40) was preserved!
    expect(ctrl.getLiveListRect()).toEqual({ x: 10, y: 40, width: 200, height: 120 });
    expect([offsets.b.value, offsets.c.value]).toEqual([-40, -40]);

    // Drop commits at targetIndex 2 and clears all displacements cleanly
    ctrl.handleDrop(mkCtx(payload, 50, 150, { x: 10, y: 40, width: 200, height: 120 }));
    expect(reorders).toEqual([{ key: "a", from: 0, to: 2 }]);
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);
    session.cancel(dragId);
  });

  it("scopes session.cancel strictly to its own active dragId and resets sibling offsets on Escape/cancel and same-slot drop", () => {
    const { session, ctrl, offsets, reorders } = setupController("vertical");

    // Start an UNRELATED drag in the shared session
    const otherPayload: DragPayload = { kind: "workspace-tab", paneId: "p1", tabId: "t1" };
    const otherDragId = session.activate({
      sourceId: "tab-1",
      payload: otherPayload,
      pointer: { x: 10, y: 10 },
    });

    // Disabling this SortableList while idle MUST NOT cancel the unrelated drag!
    ctrl.syncProps({
      axis: "vertical",
      feedback: "displace",
      keys: ["a", "b", "c"],
      disabled: true,
    });
    expect(session.getStatus()).toBe("active");
    expect(session.isDraggingSource("tab-1")).toBe(true);
    session.cancel(otherDragId);

    // Re-enable and start a drag owned by this SortableList
    ctrl.syncProps({
      axis: "vertical",
      feedback: "displace",
      keys: ["a", "b", "c"],
      disabled: false,
    });
    const payload: DragPayload = { kind: "sortable-item", groupId: "L1", itemId: "a", index: 0 };
    session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload,
      axis: "vertical",
      pointer: { x: 50, y: 20 },
    });
    ctrl.beginDrag("a", 0);
    ctrl.updateFromDropContext(mkCtx(payload, 50, 70, { x: 0, y: 0, width: 200, height: 120 }));
    expect(offsets.b.value).toBe(-40);

    // Disabling while THIS list owns the drag cancels ONLY its own drag and resets offsets
    ctrl.syncProps({
      axis: "vertical",
      feedback: "displace",
      keys: ["a", "b", "c"],
      disabled: true,
    });
    expect(session.getStatus()).toBe("idle");
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);
    expect(reorders).toEqual([]);

    // Same-slot drop resets offsets without calling onReorder
    ctrl.syncProps({
      axis: "vertical",
      feedback: "displace",
      keys: ["a", "b", "c"],
      disabled: false,
    });
    const dragId2 = session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload,
      axis: "vertical",
      pointer: { x: 50, y: 20 },
    });
    ctrl.beginDrag("a", 0);
    ctrl.updateFromDropContext(mkCtx(payload, 50, 70, { x: 0, y: 0, width: 200, height: 120 }));
    expect(offsets.b.value).toBe(-40);
    ctrl.handleDrop(mkCtx(payload, 50, 15, { x: 0, y: 0, width: 200, height: 120 }));
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);
    expect(reorders).toEqual([]);
    session.cancel(dragId2);
  });

  it("supports custom payloads, external hover indicator slots (including empty lists), mid-drag layout updates, and external drop", () => {
    const session = createDragSession();
    const externalDrops: Array<{ payload: DragPayload; insertionIndex: number }> = [];
    const ctrl = createSortableController({
      listId: "pane-b",
      session,
      axis: "horizontal",
      feedback: "indicator",
      keys: ["d", "e"],
      disabled: false,
      writeDisplacement: () => {},
      onCommitReorder: () => {},
      onExternalDrop: (payload, insertionIndex) => {
        externalDrops.push({ payload, insertionIndex });
      },
    });
    ctrl.reportRowLayout("d", { x: 0, y: 0, width: 100, height: 32 });
    ctrl.reportRowLayout("e", { x: 104, y: 0, width: 100, height: 32 });

    const incoming: DragPayload = { kind: "workspace-tab", paneId: "pane-a", tabId: "tab-x" };
    const listRect: WindowRect = { x: 400, y: 10, width: 300, height: 36 };

    const seq = ctrl.beginExternalHover();
    // Simulate freshly measured row rects (e.g. after an equal-width reorder)
    ctrl.applyMeasuredListRect(seq, listRect);
    ctrl.applyMeasuredRowRect(seq, "d", { x: 400, y: 10, width: 100, height: 32 });
    ctrl.applyMeasuredRowRect(seq, "e", { x: 504, y: 10, width: 100, height: 32 });

    // Hover before midpoint of d -> indicator index 0
    ctrl.updateFromDropContext({
      payload: incoming,
      pointer: { x: 420, y: 20, dx: 0, dy: 0 },
      targetRect: listRect,
      localPoint: { x: 20, y: 10 },
    });
    expect(ctrl.getIndicatorState()).toEqual({ index: 0, offset: 0 });

    // Hover between d and e -> indicator index 1 at gap midpoint (102)
    ctrl.updateFromDropContext({
      payload: incoming,
      pointer: { x: 520, y: 20, dx: 0, dy: 0 },
      targetRect: listRect,
      localPoint: { x: 120, y: 10 },
    });
    expect(ctrl.getIndicatorState()).toEqual({ index: 1, offset: 102 });

    // Hover past midpoint of e -> indicator index 2 at end of e (204)
    ctrl.updateFromDropContext({
      payload: incoming,
      pointer: { x: 650, y: 20, dx: 0, dy: 0 },
      targetRect: listRect,
      localPoint: { x: 250, y: 10 },
    });
    expect(ctrl.getIndicatorState()).toEqual({ index: 2, offset: 204 });

    // Leave clears indicator cleanly
    ctrl.handleLeave();
    expect(ctrl.getIndicatorState()).toBeNull();

    // Re-enter and drop at index 1
    ctrl.beginExternalHover();
    ctrl.handleDrop({
      payload: incoming,
      pointer: { x: 520, y: 20, dx: 0, dy: 0 },
      targetRect: listRect,
      localPoint: { x: 120, y: 10 },
    });
    expect(ctrl.getIndicatorState()).toBeNull();
    expect(externalDrops).toEqual([{ payload: incoming, insertionIndex: 1 }]);

    // Empty target list accepts external drop at index 0
    ctrl.syncProps({
      axis: "horizontal",
      feedback: "indicator",
      keys: [],
      disabled: false,
      onExternalDrop: (payload, insertionIndex) => {
        externalDrops.push({ payload, insertionIndex });
      },
    });
    ctrl.beginExternalHover();
    ctrl.updateFromDropContext({
      payload: incoming,
      pointer: { x: 450, y: 20, dx: 0, dy: 0 },
      targetRect: listRect,
      localPoint: { x: 50, y: 10 },
    });
    expect(ctrl.getIndicatorState()).toEqual({ index: 0, offset: 0 });
    ctrl.handleDrop({
      payload: incoming,
      pointer: { x: 450, y: 20, dx: 0, dy: 0 },
      targetRect: listRect,
      localPoint: { x: 50, y: 10 },
    });
    expect(externalDrops).toEqual([
      { payload: incoming, insertionIndex: 1 },
      { payload: incoming, insertionIndex: 0 },
    ]);
  });

  it("defers displacement reset for pointer and keyboard commits when onCommitReorder returns true, and resets immediately when rejected", () => {
    const { session, ctrl, offsets, reorders } = setupController("vertical");
    let deferCommit = true;
    const press = (key: string) => ({ key, preventDefault: () => {} });
    ctrl.syncProps({
      axis: "vertical",
      feedback: "displace",
      keys: ["a", "b", "c"],
      disabled: false,
      onCommitReorder: (key, from, to) => {
        reorders.push({ key, from, to });
        return deferCommit;
      },
    });
    const payload: DragPayload = { kind: "sortable-item", groupId: "L1", itemId: "a", index: 0 };
    const dragId1 = session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload,
      axis: "vertical",
      pointer: { x: 50, y: 20 },
    });
    ctrl.beginDrag("a", 0);
    ctrl.updateFromDropContext(mkCtx(payload, 50, 110, { x: 0, y: 0, width: 200, height: 120 }));
    expect([offsets.b.value, offsets.c.value]).toEqual([-40, -40]);

    // Committed pointer drop with deferred host reconciliation holds sibling displacements until post-commit reset.
    ctrl.handleDrop(mkCtx(payload, 50, 110, { x: 0, y: 0, width: 200, height: 120 }));
    expect(reorders).toEqual([{ key: "a", from: 0, to: 2 }]);
    expect([offsets.b.value, offsets.c.value]).toEqual([-40, -40]);
    ctrl.resetDisplacements();
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);
    session.cancel(dragId1);

    // Keyboard commit (Space -> ArrowDown -> Enter) shares the exact same defer-until-reconcile path.
    expect(ctrl.handleKeyDown("a", press(" "))).toBe(true);
    expect(ctrl.handleKeyDown("a", press("ArrowDown"))).toBe(true);
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([40, -40, 0]);
    expect(ctrl.handleKeyDown("a", press("Enter"))).toBe(true);
    expect(reorders.at(-1)).toEqual({ key: "a", from: 0, to: 1 });
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([40, -40, 0]);
    ctrl.resetDisplacements();
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);

    // Rejected commits (returns false) reset displacements immediately for both pointer and keyboard.
    deferCommit = false;
    const dragId2 = session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload,
      axis: "vertical",
      pointer: { x: 50, y: 20 },
    });
    ctrl.beginDrag("a", 0);
    ctrl.updateFromDropContext(mkCtx(payload, 50, 70, { x: 0, y: 0, width: 200, height: 120 }));
    expect(offsets.b.value).toBe(-40);
    ctrl.handleDrop(mkCtx(payload, 50, 70, { x: 0, y: 0, width: 200, height: 120 }));
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);
    session.cancel(dragId2);

    expect(ctrl.handleKeyDown("a", press(" "))).toBe(true);
    expect(ctrl.handleKeyDown("a", press("ArrowDown"))).toBe(true);
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([40, -40, 0]);
    expect(ctrl.handleKeyDown("a", press("Enter"))).toBe(true);
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);
  });

  it("cancels an active drag and prunes cached layouts when the dragged key is removed from data", () => {
    const { session, ctrl, offsets, reorders } = setupController("vertical");
    const payload: DragPayload = { kind: "sortable-item", groupId: "L1", itemId: "a", index: 0 };
    session.activate({
      sourceId: sortableSourceId("L1", "a"),
      payload,
      axis: "vertical",
      pointer: { x: 50, y: 20 },
    });
    ctrl.beginDrag("a", 0);
    ctrl.updateFromDropContext(mkCtx(payload, 50, 70, { x: 0, y: 0, width: 200, height: 120 }));
    expect([session.getStatus(), offsets.b.value]).toEqual(["active", -40]);

    // Removing the dragged item cancels the active session and clears displacements.
    ctrl.syncProps({
      axis: "vertical",
      feedback: "displace",
      keys: ["b", "c"],
      disabled: false,
    });
    expect(session.getStatus()).toBe("idle");
    expect([offsets.a.value, offsets.b.value, offsets.c.value]).toEqual([0, 0, 0]);
    expect(reorders).toEqual([]);
  });

  it("preserves full-list indices across sparse noncontiguous virtualized measurement windows in displace and indicator modes", () => {
    const allKeys = Array.from({ length: 100 }, (_, i) => `k${i}`);
    const rowHeight = 40;
    const measuredIndices = [
      ...Array.from({ length: 10 }, (_, i) => i),
      ...Array.from({ length: 10 }, (_, i) => 80 + i),
    ];

    const runSparseDrag = (
      feedback: "displace" | "indicator",
      fromIndex: number,
      dropLocalY: number,
    ) => {
      const session = createDragSession();
      let emittedOrder: string[] | null = null;
      const offsets = new Map<string, DisplacementCell>();
      const ctrl = createSortableController({
        listId: `sparse-${feedback}`,
        session,
        axis: "vertical",
        feedback,
        keys: allKeys,
        disabled: false,
        writeDisplacement: (cell, value) => {
          cell.value = value;
        },
        onCommitReorder: (_key, from, to, startKeys) => {
          emittedOrder = moveItem(startKeys, from, to);
        },
      });
      for (const idx of measuredIndices) {
        const key = allKeys[idx]!;
        const cell: DisplacementCell = { value: 0 };
        offsets.set(key, cell);
        ctrl.registerRowOffset(key, cell);
        ctrl.reportRowLayout(key, { x: 0, y: idx * rowHeight, width: 200, height: rowHeight });
      }
      const movedKey = allKeys[fromIndex]!;
      const payload: DragPayload = {
        kind: "sortable-item",
        groupId: `sparse-${feedback}`,
        itemId: movedKey,
        index: fromIndex,
      };
      const listRect: WindowRect = { x: 0, y: 0, width: 200, height: allKeys.length * rowHeight };
      const dragId = session.activate({
        sourceId: sortableSourceId(`sparse-${feedback}`, movedKey),
        payload,
        axis: "vertical",
        pointer: { x: 50, y: fromIndex * rowHeight + 20 },
      });
      ctrl.beginDrag(movedKey, fromIndex);
      ctrl.updateFromDropContext(mkCtx(payload, 50, dropLocalY, listRect));
      const displacementSnapshot = new Map<string, number>();
      for (const [key, cell] of offsets) {
        if (cell.value !== 0) displacementSnapshot.set(key, cell.value);
      }
      const indicatorSnapshot = ctrl.getIndicatorState();
      ctrl.handleDrop(mkCtx(payload, 50, dropLocalY, listRect));
      session.cancel(dragId);
      return { emittedOrder, displacementSnapshot, indicatorSnapshot };
    };

    // Displace mode: dragging k84 past k85 (mid 85*40 + 20 = 3420) moves it exactly one slot (84 -> 85).
    const displaceDown = runSparseDrag("displace", 84, 85 * rowHeight + 25);
    expect(displaceDown.displacementSnapshot).toEqual(new Map([["k85", -rowHeight]]));
    expect(displaceDown.emittedOrder).toEqual(moveItem(allKeys, 84, 85));

    // Displace mode: dragging k85 upward past k84 (mid 3380) moves it back one slot (85 -> 84).
    const displaceUp = runSparseDrag("displace", 85, 84 * rowHeight + 15);
    expect(displaceUp.displacementSnapshot).toEqual(new Map([["k84", rowHeight]]));
    expect(displaceUp.emittedOrder).toEqual(moveItem(allKeys, 85, 84));

    // Indicator mode across the same sparse window: 84 -> 85, 85 -> 84, and gap boundaries 8 -> 9, 81 -> 80.
    const indicatorDown = runSparseDrag("indicator", 84, 85 * rowHeight + 25);
    expect(indicatorDown.indicatorSnapshot).toEqual({ index: 86, offset: 86 * rowHeight });
    expect(indicatorDown.emittedOrder).toEqual(moveItem(allKeys, 84, 85));

    const indicatorUp = runSparseDrag("indicator", 85, 84 * rowHeight + 15);
    expect(indicatorUp.indicatorSnapshot).toEqual({ index: 84, offset: 84 * rowHeight });
    expect(indicatorUp.emittedOrder).toEqual(moveItem(allKeys, 85, 84));

    // Dragging k8 just past k9's midpoint stays at the end of the top window (index 9), never jumping the gap to 79.
    const topWindowBoundary = runSparseDrag("indicator", 8, 9 * rowHeight + 25);
    expect(topWindowBoundary.indicatorSnapshot).toEqual({ index: 10, offset: 10 * rowHeight });
    expect(topWindowBoundary.emittedOrder).toEqual(moveItem(allKeys, 8, 9));

    // Dragging k81 just above k80's midpoint stays at the start of the bottom window (index 80).
    const bottomWindowBoundary = runSparseDrag("indicator", 81, 80 * rowHeight + 10);
    expect(bottomWindowBoundary.indicatorSnapshot).toEqual({ index: 80, offset: 80 * rowHeight });
    expect(bottomWindowBoundary.emittedOrder).toEqual(moveItem(allKeys, 81, 80));
  });

  it("applies current displacement immediately to a sibling registered after a pointer or keyboard move and clears on cancel", () => {
    const keys = ["a", "b", "c", "d"];
    const rowHeight = 40;
    const session = createDragSession();
    const writes: Array<{ key: string; value: number; animate: boolean }> = [];
    const offsets = new Map<string, DisplacementCell>();
    const ctrl = createSortableController({
      listId: "late-register",
      session,
      axis: "vertical",
      feedback: "displace",
      keys,
      disabled: false,
      writeDisplacement: (cell, value, animate) => {
        cell.value = value;
        for (const [k, c] of offsets) {
          if (c === cell) writes.push({ key: k, value, animate });
        }
      },
      onCommitReorder: () => {},
    });

    for (let i = 0; i < keys.length; i += 1) {
      ctrl.reportRowLayout(keys[i]!, { x: 0, y: i * rowHeight, width: 200, height: rowHeight });
    }

    // Pointer drag: register only a and b upfront; c is measured (placeholder slot) but mounts mid-drag.
    const aCell: DisplacementCell = { value: 0 };
    const bCell: DisplacementCell = { value: 0 };
    offsets.set("a", aCell);
    offsets.set("b", bCell);
    ctrl.registerRowOffset("a", aCell);
    ctrl.registerRowOffset("b", bCell);

    const payload: DragPayload = {
      kind: "sortable-item",
      groupId: "late-register",
      itemId: "a",
      index: 0,
    };
    const listRect: WindowRect = { x: 0, y: 0, width: 200, height: keys.length * rowHeight };
    const dragId = session.activate({
      sourceId: sortableSourceId("late-register", "a"),
      payload,
      axis: "vertical",
      pointer: { x: 50, y: 20 },
    });
    ctrl.beginDrag("a", 0);
    ctrl.updateFromDropContext(mkCtx(payload, 50, 2 * rowHeight + 25, listRect));
    expect(bCell.value).toBe(-rowHeight);

    // Register c AFTER the move with no subsequent pointermove: it must immediately receive -40 (unanimated).
    const cCell: DisplacementCell = { value: 0 };
    offsets.set("c", cCell);
    writes.length = 0;
    ctrl.registerRowOffset("c", cCell);
    expect(cCell.value).toBe(-rowHeight);
    expect(writes).toEqual([{ key: "c", value: -rowHeight, animate: false }]);

    // Cancelling the pointer drag clears c's displacement too.
    ctrl.cancelActiveDrag();
    session.cancel(dragId);
    expect(cCell.value).toBe(0);
    ctrl.unregisterRowOffset("c", cCell);

    // Keyboard lift: move "a" down two slots while "c" is unmounted, then mount "c".
    const prevent = () => {};
    expect(ctrl.handleKeyDown("a", { key: " ", preventDefault: prevent })).toBe(true);
    expect(ctrl.handleKeyDown("a", { key: "ArrowDown", preventDefault: prevent })).toBe(true);
    expect(ctrl.handleKeyDown("a", { key: "ArrowDown", preventDefault: prevent })).toBe(true);
    expect(bCell.value).toBe(-rowHeight);

    const cKbCell: DisplacementCell = { value: 0 };
    offsets.set("c", cKbCell);
    writes.length = 0;
    ctrl.registerRowOffset("c", cKbCell);
    expect(cKbCell.value).toBe(-rowHeight);
    expect(writes).toEqual([{ key: "c", value: -rowHeight, animate: false }]);

    // Cancelling the keyboard lift clears c's displacement.
    expect(ctrl.handleKeyDown("a", { key: "Escape", preventDefault: prevent })).toBe(true);
    expect(cKbCell.value).toBe(0);
  });
});
