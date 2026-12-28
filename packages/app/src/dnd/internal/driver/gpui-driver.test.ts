import { describe, expect, it } from "vitest";
import type { DragPayload, DropContext } from "../../types";
import { createDragSession } from "../session";
import {
  createGpuiPointerController,
  type GpuiCaptureHandlers,
  type GpuiPointerSample,
} from "./gpui-controller";

const FILE_PAYLOAD: DragPayload = {
  kind: "workspace-file",
  serverId: "s1",
  workspaceId: "w1",
  path: "src/app.ts",
  selection: { kind: "whole_file" },
};
const TAB_PAYLOAD: DragPayload = { kind: "workspace-tab", paneId: "p1", tabId: "t1" };

interface ActiveFakeCapture {
  handlers: GpuiCaptureHandlers;
  stopped: number;
}

function createFakeCapture(mode: "normal" | "unavailable" | "sync-cancel" = "normal") {
  const starts: ActiveFakeCapture[] = [];

  return {
    starts,
    latest: () => starts.at(-1) ?? null,
    startCapture: (handlers: GpuiCaptureHandlers) => {
      if (mode === "unavailable") return null;
      const entry: ActiveFakeCapture = { handlers, stopped: 0 };
      starts.push(entry);
      if (mode === "sync-cancel") handlers.onCancel();
      return {
        stop() {
          entry.stopped += 1;
        },
      };
    },
    emitMove: (entry: ActiveFakeCapture, x: number, y: number) => entry.handlers.onMove({ x, y }),
    emitUp: (entry: ActiveFakeCapture, x: number, y: number) => entry.handlers.onUp({ x, y }),
    emitCancel: (entry: ActiveFakeCapture) => entry.handlers.onCancel(),
  };
}

const sample = (
  pageX: number,
  pageY: number,
  overrides: Partial<GpuiPointerSample> = {},
): GpuiPointerSample => ({
  pointerId: 1,
  button: 0,
  buttons: 1,
  pageX,
  pageY,
  ...overrides,
});

describe("GpuiPointerController", () => {
  it("activates at 6px (not 5px), updates overlay directly, ignores non-primary buttons, ignores takeover cancel, and drops with exact localPoint", () => {
    const overlayMoves: Array<[number, number]> = [];
    const drops: DropContext[] = [];
    const ends: boolean[] = [];
    const session = createDragSession({
      onOverlayPointerMove: (x, y) => overlayMoves.push([x, y]),
    });
    session.registerTarget({
      id: "composer",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 200, y: 100, width: 160, height: 80 }),
      match: (p) =>
        p.kind === "workspace-file" ? { onDrop: (ctx) => void drops.push(ctx) } : null,
    });

    const fake = createFakeCapture();
    const ctrl = createGpuiPointerController(
      session,
      { startCapture: fake.startCapture },
      {
        id: "file-1",
        payload: FILE_PAYLOAD,
        disabled: false,
        handleOnly: false,
        axis: "both",
        onDragEnd: ({ dropped }) => ends.push(dropped),
      },
    );

    // Non-primary buttons never arm.
    ctrl.onPointerDown(sample(10, 10, { button: 2, buttons: 2 }), false);
    ctrl.onPointerMove(sample(30, 10, { button: -1, buttons: 2 }));
    expect([session.getStatus(), fake.starts.length]).toEqual(["idle", 0]);

    // 5px stays pending; releasing below threshold does not start capture.
    ctrl.onPointerDown(sample(10, 10), false);
    ctrl.onPointerMove(sample(15, 10, { button: -1 }));
    expect([session.getStatus(), fake.starts.length]).toEqual(["idle", 0]);
    ctrl.onPointerUp(sample(15, 10, { buttons: 0 }));
    ctrl.onPointerMove(sample(40, 10, { button: -1, buttons: 0 }));
    expect([session.getStatus(), fake.starts.length]).toEqual(["idle", 0]);

    // Moving 6px activates capture and updates overlay SharedValue callback.
    ctrl.onPointerDown(sample(10, 10), false);
    ctrl.onPointerMove(sample(16, 10, { button: -1 }));
    expect(session.getStatus()).toBe("active");
    const capture = fake.latest()!;
    expect(overlayMoves).toEqual([[16, 10]]);

    // Takeover emits topPointerCancel on the View; active capture must ignore View cancel/move/up.
    ctrl.onPointerCancel(1);
    ctrl.onPointerMove(sample(500, 500, { button: -1 }));
    ctrl.onPointerUp(sample(500, 500, { buttons: 0 }));
    expect(session.getStatus()).toBe("active");

    // Native capture moves drive overlay + hit-test, and onUp delivers onDrop.
    fake.emitMove(capture, 250, 130);
    fake.emitMove(capture, 260, 145);
    expect(overlayMoves).toEqual([
      [16, 10],
      [250, 130],
      [260, 145],
    ]);
    fake.emitUp(capture, 260, 145);
    expect(session.getStatus()).toBe("idle");
    expect(capture.stopped).toBe(0);
    expect(ends).toEqual([true]);
    expect(drops).toHaveLength(1);
    expect(drops[0]?.payload).toEqual(FILE_PAYLOAD);
    expect(drops[0]?.localPoint).toEqual({ x: 60, y: 45 });
  });

  it("enforces handleOnly, axis locking, and pending cancel/unheld-button reset", () => {
    const overlayMoves: Array<[number, number]> = [];
    const session = createDragSession({
      onOverlayPointerMove: (x, y) => overlayMoves.push([x, y]),
    });
    const fake = createFakeCapture();
    const ctrl = createGpuiPointerController(
      session,
      { startCapture: fake.startCapture },
      {
        id: "row-1",
        payload: TAB_PAYLOAD,
        disabled: false,
        handleOnly: true,
        axis: "horizontal",
      },
    );

    // Body press ignored when handleOnly=true.
    ctrl.onPointerDown(sample(10, 20), false);
    ctrl.onPointerMove(sample(30, 20, { button: -1 }));
    expect([session.getStatus(), fake.starts.length]).toEqual(["idle", 0]);

    // Pending cancel (e.g. window blur before 6px) clears pending state.
    ctrl.onPointerDown(sample(10, 20), true);
    ctrl.onPointerCancel(1);
    ctrl.onPointerMove(sample(30, 20, { button: -1 }));
    expect([session.getStatus(), fake.starts.length]).toEqual(["idle", 0]);

    // Hover move with buttons=0 resets pending state instead of arming.
    ctrl.onPointerDown(sample(10, 20), true);
    ctrl.onPointerMove(sample(30, 20, { button: -1, buttons: 0 }));
    expect([session.getStatus(), fake.starts.length]).toEqual(["idle", 0]);

    // Handle press arms at 6px and constrains vertical movement for horizontal axis.
    ctrl.onPointerDown(sample(10, 20), true);
    ctrl.onPointerMove(sample(16, 20, { button: -1 }));
    const capture = fake.latest()!;
    fake.emitMove(capture, 80, 99);
    expect(overlayMoves).toEqual([
      [16, 20],
      [80, 20],
    ]);
    fake.emitUp(capture, 80, 99);
    expect(session.getStatus()).toBe("idle");
  });

  it("cancels session cleanly on native cancel without calling onDrop or handle.stop()", () => {
    let droppedCount = 0;
    let leftCount = 0;
    const ends: boolean[] = [];
    const session = createDragSession();
    session.registerTarget({
      id: "zone",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 300, height: 300 }),
      match: () => ({
        onLeave: () => void (leftCount += 1),
        onDrop: () => void (droppedCount += 1),
      }),
    });
    const fake = createFakeCapture();
    const ctrl = createGpuiPointerController(
      session,
      { startCapture: fake.startCapture },
      {
        id: "src",
        payload: FILE_PAYLOAD,
        disabled: false,
        handleOnly: false,
        axis: "both",
        onDragEnd: ({ dropped }) => ends.push(dropped),
      },
    );

    ctrl.onPointerDown(sample(10, 10), false);
    ctrl.onPointerMove(sample(20, 10, { button: -1 }));
    const capture = fake.latest()!;
    fake.emitMove(capture, 50, 50);
    fake.emitCancel(capture);

    expect([session.getStatus(), droppedCount, leftCount, ends, capture.stopped]).toEqual([
      "idle",
      0,
      1,
      [false],
      0,
    ]);
  });

  it("stops capture handle on unmount (dispose) and when disabled mid-drag", () => {
    const ends: boolean[] = [];
    const session = createDragSession();
    const fake = createFakeCapture();
    const baseCfg = {
      id: "src",
      payload: FILE_PAYLOAD,
      disabled: false,
      handleOnly: false,
      axis: "both" as const,
      onDragEnd: ({ dropped }: { dropped: boolean }) => ends.push(dropped),
    };
    const ctrl = createGpuiPointerController(session, { startCapture: fake.startCapture }, baseCfg);

    // Disable mid-drag stops handle exactly once and cancels session.
    ctrl.onPointerDown(sample(0, 0), false);
    ctrl.onPointerMove(sample(10, 0, { button: -1 }));
    const first = fake.latest()!;
    ctrl.updateConfig({ ...baseCfg, disabled: true });
    expect([session.getStatus(), first.stopped, ends]).toEqual(["idle", 1, [false]]);

    // Re-enable, start a second drag, and unmount via dispose().
    ctrl.updateConfig(baseCfg);
    ctrl.onPointerDown(sample(0, 0), false);
    ctrl.onPointerMove(sample(10, 0, { button: -1 }));
    const second = fake.latest()!;
    ctrl.dispose();
    expect([session.getStatus(), second.stopped, ends]).toEqual(["idle", 1, [false, false]]);

    // Virtualized row unmount (preserveActive: true) keeps capture alive until drop or session cancel.
    const drops: string[] = [];
    session.registerTarget({
      id: "zone",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 300, height: 300 }),
      match: (p) => ({ onDrop: () => void drops.push(p.kind) }),
    });
    ctrl.onPointerDown(sample(0, 0), false);
    ctrl.onPointerMove(sample(10, 0, { button: -1 }));
    const third = fake.latest()!;
    ctrl.dispose({ preserveActive: true });
    expect([session.getStatus(), third.stopped]).toEqual(["active", 0]);
    fake.emitMove(third, 60, 80);
    fake.emitUp(third, 60, 80);
    expect([session.getStatus(), drops, ends]).toEqual([
      "idle",
      ["workspace-file"],
      [false, false, true],
    ]);
  });

  it("ignores stale callbacks from a revoked capture after restarting capture on the same controller", () => {
    const overlayMoves: Array<[number, number]> = [];
    const drops: string[] = [];
    const session = createDragSession({
      onOverlayPointerMove: (x, y) => overlayMoves.push([x, y]),
    });
    session.registerTarget({
      id: "zone",
      disabled: false,
      priority: 0,
      depth: 0,
      scrollContainerIds: [],
      measure: (cb) => cb({ x: 0, y: 0, width: 300, height: 300 }),
      match: (p) => ({ onDrop: () => void drops.push(p.kind) }),
    });
    const fake = createFakeCapture();
    const ctrl1 = createGpuiPointerController(
      session,
      { startCapture: fake.startCapture },
      { id: "s1", payload: FILE_PAYLOAD, disabled: false, handleOnly: false, axis: "both" },
    );
    const ctrl2 = createGpuiPointerController(
      session,
      { startCapture: fake.startCapture },
      { id: "s2", payload: TAB_PAYLOAD, disabled: false, handleOnly: false, axis: "both" },
    );

    // First capture on ctrl1 gets revoked by competing ctrl2.
    ctrl1.onPointerDown(sample(0, 0), false);
    ctrl1.onPointerMove(sample(10, 0, { button: -1 }));
    const staleCap = fake.latest()!;

    ctrl2.onPointerDown(sample(50, 50), false);
    ctrl2.onPointerMove(sample(60, 50, { button: -1 }));
    const cap2 = fake.latest()!;
    expect([session.isDraggingSource("s2"), staleCap.stopped, cap2.stopped]).toEqual([true, 1, 0]);
    fake.emitCancel(cap2);

    // Start a fresh capture on the SAME ctrl1; stale callbacks from staleCap must be ignored.
    overlayMoves.length = 0;
    ctrl1.onPointerDown(sample(20, 20), false);
    ctrl1.onPointerMove(sample(30, 20, { button: -1 }));
    const freshCap = fake.latest()!;
    expect(overlayMoves).toEqual([[30, 20]]);

    fake.emitMove(staleCap, 250, 250);
    fake.emitCancel(staleCap);
    fake.emitUp(staleCap, 250, 250);
    expect([session.isDraggingSource("s1"), overlayMoves, drops]).toEqual([true, [[30, 20]], []]);

    // The active fresh capture on ctrl1 still moves and drops cleanly.
    fake.emitMove(freshCap, 110, 120);
    fake.emitUp(freshCap, 110, 120);
    expect([session.getStatus(), overlayMoves, drops]).toEqual([
      "idle",
      [
        [30, 20],
        [110, 120],
      ],
      ["workspace-file"],
    ]);
  });

  it("handles unavailable capture and synchronous startCapture cancel gracefully", () => {
    const session = createDragSession();
    const unavailable = createFakeCapture("unavailable");
    let dragStarts = 0;
    const ctrl = createGpuiPointerController(
      session,
      { startCapture: unavailable.startCapture },
      {
        id: "src",
        payload: FILE_PAYLOAD,
        disabled: false,
        handleOnly: false,
        axis: "both",
        onDragStart: () => void (dragStarts += 1),
      },
    );

    ctrl.onPointerDown(sample(0, 0), false);
    ctrl.onPointerMove(sample(10, 0, { button: -1 }));
    expect([session.getStatus(), dragStarts]).toEqual(["idle", 0]);

    // Synchronous cancel inside startCapture does not leave session active.
    const syncCancel = createFakeCapture("sync-cancel");
    const ctrl2 = createGpuiPointerController(
      session,
      { startCapture: syncCancel.startCapture },
      {
        id: "src2",
        payload: FILE_PAYLOAD,
        disabled: false,
        handleOnly: false,
        axis: "both",
        onDragStart: () => void (dragStarts += 1),
      },
    );
    ctrl2.onPointerDown(sample(0, 0), false);
    ctrl2.onPointerMove(sample(10, 0, { button: -1 }));
    expect([session.getStatus(), dragStarts]).toEqual(["idle", 0]);
  });
});
