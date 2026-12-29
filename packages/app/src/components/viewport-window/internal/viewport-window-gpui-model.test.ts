import { describe, expect, it } from "vitest";
import { INITIAL_CELL, type CellSnapshot } from "./viewport-window-core";
import {
  createGpuiViewportWindowModel,
  type FrameScheduler,
  type MeasurableNode,
  type NativeScrollContainerNode,
} from "./viewport-window-gpui-model";

function createManualScheduler(): FrameScheduler & { flush: () => void } {
  let nextId = 1;
  const callbacks = new Map<number, () => void>();
  return {
    requestFrame(callback) {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    },
    cancelFrame(id) {
      callbacks.delete(id);
    },
    flush() {
      const pending = Array.from(callbacks.values());
      callbacks.clear();
      for (const callback of pending) {
        callback();
      }
    },
  };
}

describe("createGpuiViewportWindowModel", () => {
  it("falls back to cached viewportHeight when active and getBoundingClientRect().height is transiently 0", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    let measuredViewportHeight = 200;
    const innerNode: MeasurableNode = {
      getBoundingClientRect: () => ({ top: 0, height: 2000 }),
    };
    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: measuredViewportHeight }),
      getInnerViewRef: () => innerNode,
    };

    const snapshots: CellSnapshot[] = [];
    const cell = model.createCell({
      parent: null,
      publish: (snap) => snapshots.push(snap),
    });
    const cellNode: MeasurableNode = {
      getBoundingClientRect: () => ({ top: 0, height: 40 }),
    };
    cell.setEstimate(40);
    cell.attach(cellNode);
    model.attachViewport(scrollNode);

    expect(snapshots.at(-1)?.mounted).toBe(true);

    // Transient unlaid-out frame while active: getBoundingClientRect reports 0, cached height is 200.
    measuredViewportHeight = 0;
    model.onScroll(10);
    scheduler.flush();
    expect(snapshots.at(-1)?.mounted).toBe(true);

    // Explicit inactive transition unmounts immediately even though cached height is still 200.
    model.setActive(false);
    expect(snapshots.at(-1)?.mounted).toBe(false);

    // Reactivating restores immediately from cached height even if rect is still transiently 0.
    model.setActive(true);
    expect(snapshots.at(-1)?.mounted).toBe(true);

    // Explicit layout of height 0 clears cached viewportHeight and unmounts.
    model.onViewportLayout(0);
    scheduler.flush();
    expect(snapshots.at(-1)?.mounted).toBe(false);
  });

  it("preserves scrollY when a hidden container reports contentHeight 0 before restoring", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    let measuredViewportHeight = 200;
    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: measuredViewportHeight }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 2000 }),
      }),
    };

    let farSnap: CellSnapshot = INITIAL_CELL;
    const farCell = model.createCell({
      parent: null,
      publish: (snap) => {
        farSnap = snap;
      },
    });
    farCell.attach({ getBoundingClientRect: () => ({ top: 840, height: 40 }) });
    model.attachViewport(scrollNode);

    model.onScroll(800, 200);
    scheduler.flush();
    expect(farSnap.mounted).toBe(true);

    // Hiding reports contentHeight 0 and layout height 0; scrollY must stay 800 on restore.
    measuredViewportHeight = 0;
    model.onContentSizeChange(0);
    model.onViewportLayout(0);
    scheduler.flush();
    expect(farSnap.mounted).toBe(false);

    measuredViewportHeight = 200;
    model.onViewportLayout(200);
    expect(farSnap.mounted).toBe(true);
  });

  it("cancels live native scroll offset drift by measuring cells in content space", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    // Native scroll has moved 600px, while Fabric's inner view rect already reflects an offset of -480px.
    let innerTop = 0;
    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: 200 }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: innerTop, height: 2000 }),
      }),
    };

    let topSnap: CellSnapshot = INITIAL_CELL;
    let farSnap: CellSnapshot = INITIAL_CELL;
    const topCell = model.createCell({
      parent: null,
      publish: (snap) => {
        topSnap = snap;
      },
    });
    const farCell = model.createCell({
      parent: null,
      publish: (snap) => {
        farSnap = snap;
      },
    });

    topCell.attach({ getBoundingClientRect: () => ({ top: innerTop + 0, height: 40 }) });
    farCell.attach({ getBoundingClientRect: () => ({ top: innerTop + 700, height: 40 }) });
    model.attachViewport(scrollNode);

    expect(topSnap.mounted).toBe(true);
    expect(farSnap.mounted).toBe(false);

    // Scroll to 600 with arbitrary innerTop drift (-480): content-space top is still 0 and 700.
    innerTop = -480;
    model.onScroll(600, 200);
    scheduler.flush();

    expect(topSnap.mounted).toBe(false);
    expect(farSnap.mounted).toBe(true);
  });

  it("re-measures cells on notifyContentLayout when leading height shifts cells without cell onLayout", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    let leadingOffset = 600;
    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: 200 }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 2000 }),
      }),
    };

    let snap: CellSnapshot = INITIAL_CELL;
    const cell = model.createCell({
      parent: null,
      publish: (next) => {
        snap = next;
      },
    });
    cell.attach({
      getBoundingClientRect: () => ({ top: leadingOffset, height: 40 }),
    });
    model.attachViewport(scrollNode);
    expect(snap.mounted).toBe(false);

    // Leading shrinks to 0 without firing cell.onLayout; notifyContentLayout triggers re-measurement.
    leadingOffset = 0;
    model.notifyContentLayout();
    scheduler.flush();
    expect(snap.mounted).toBe(true);
  });

  it("cancels pending blur when focus stays inside the same cell and releases parent hold on real blur", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: 200 }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 2000 }),
      }),
    };

    let parentSnap: CellSnapshot = INITIAL_CELL;
    let childSnap: CellSnapshot = INITIAL_CELL;
    const parent = model.createCell({
      parent: null,
      publish: (next) => {
        parentSnap = next;
      },
    });
    const child = model.createCell({
      parent,
      publish: (next) => {
        childSnap = next;
      },
    });

    parent.attach({ getBoundingClientRect: () => ({ top: 0, height: 80 }) });
    child.attach({ getBoundingClientRect: () => ({ top: 0, height: 40 }) });
    model.attachViewport(scrollNode);

    model.cellEvents.onFocus(child);
    model.onScroll(1000, 200);
    scheduler.flush();
    expect(parentSnap.mounted).toBe(true);
    expect(childSnap.mounted).toBe(true);

    // Focus transfers between descendants inside child before the next frame: neither unmounts.
    model.cellEvents.onBlur(child);
    model.cellEvents.onFocus(child);
    scheduler.flush();
    expect(parentSnap.mounted).toBe(true);
    expect(childSnap.mounted).toBe(true);

    // Real blur settles on the next frame and releases the ancestor hold too.
    model.cellEvents.onBlur(child);
    scheduler.flush();
    expect(childSnap.mounted).toBe(false);
    expect(parentSnap.mounted).toBe(false);
  });
});
