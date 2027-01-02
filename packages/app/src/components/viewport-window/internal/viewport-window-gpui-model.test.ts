import { describe, expect, it } from "vitest";
import { INITIAL_CELL, type CellSnapshot } from "./viewport-window-core";
import {
  createGpuiViewportWindowModel,
  type FrameScheduler,
  type MeasurableNode,
  type NativeScrollContainerNode,
} from "./viewport-window-gpui-model";

function createManualScheduler(): FrameScheduler & {
  flush: () => void;
  pendingCount: () => number;
} {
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
    pendingCount() {
      return callbacks.size;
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

  it("skips scheduling and getBoundingClientRect() polling when vertical heights are unchanged", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    let viewportRectCalls = 0;
    let innerRectCalls = 0;
    let cellRectCalls = 0;

    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect() {
        viewportRectCalls += 1;
        return { top: 0, height: 200 };
      },
      getInnerViewRef: () => ({
        getBoundingClientRect() {
          innerRectCalls += 1;
          return { top: 0, height: 2000 };
        },
      }),
    };

    const cell = model.createCell({ parent: null, publish: () => {} });
    cell.attach({
      getBoundingClientRect() {
        cellRectCalls += 1;
        return { top: 0, height: 40 };
      },
    });
    const leadingRegion = {};
    const rowsRegion = {};

    model.attachViewport(scrollNode);
    model.onViewportLayout(200);
    model.onContentSizeChange(2000);
    model.notifyContentRegionLayout({ region: leadingRegion, y: 0, height: 120 });
    model.notifyContentRegionLayout({ region: rowsRegion, y: 120, height: 1880 });
    cell.recordLayoutHeight(40);
    scheduler.flush();

    viewportRectCalls = 0;
    innerRectCalls = 0;
    cellRectCalls = 0;

    // Width-only drag emits identical vertical heights repeatedly across viewport, content, cell,
    // and both sidebar content regions (`leading` and `rows`).
    for (let step = 0; step < 5; step += 1) {
      model.onViewportLayout(200);
      model.onContentSizeChange(2000);
      model.notifyContentRegionLayout({ region: leadingRegion, y: 0, height: 120 });
      model.notifyContentRegionLayout({ region: rowsRegion, y: 120, height: 1880 });
      cell.recordLayoutHeight(40);
    }

    expect(scheduler.pendingCount()).toBe(0);
    expect(viewportRectCalls).toBe(0);
    expect(innerRectCalls).toBe(0);
    expect(cellRectCalls).toBe(0);

    // Changing a region's vertical height or offset schedules a measurement pass.
    model.notifyContentRegionLayout({ region: leadingRegion, y: 0, height: 160 });
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.flush();

    model.notifyContentRegionLayout({ region: rowsRegion, y: 160, height: 1880 });
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.flush();
  });

  it("reads live viewport height on genuine content-size changes and avoids mis-clamping simultaneous shrinks", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    let measuredViewportHeight = 600;
    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: measuredViewportHeight }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 2000 }),
      }),
    };

    let targetSnap: CellSnapshot = INITIAL_CELL;
    const targetCell = model.createCell({
      parent: null,
      publish: (next) => {
        targetSnap = next;
      },
    });
    targetCell.attach({ getBoundingClientRect: () => ({ top: 1000, height: 40 }) });

    model.attachViewport(scrollNode);
    model.onViewportLayout(600);
    model.onScroll(1000, 600);
    model.onContentSizeChange(2000);
    scheduler.flush();
    expect(targetSnap.mounted).toBe(true);

    // Simultaneous shrink where onContentSizeChange(1300) arrives before onViewportLayout(100):
    // reading live viewportHeight (100) avoids mis-clamping scrollY from 1000 down to 700.
    measuredViewportHeight = 100;
    model.onContentSizeChange(1300);
    scheduler.flush();
    model.onViewportLayout(100);
    scheduler.flush();
    expect(targetSnap.mounted).toBe(true);
  });

  it("clears cached contentHeight while inactive so reopening clamps or preserves scrollY cleanly", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: 200 }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 500 }),
      }),
    };

    let bottomSnap: CellSnapshot = INITIAL_CELL;
    let targetSnap: CellSnapshot = INITIAL_CELL;
    const bottomCell = model.createCell({
      parent: null,
      publish: (next) => {
        bottomSnap = next;
      },
    });
    const targetCell = model.createCell({
      parent: null,
      publish: (next) => {
        targetSnap = next;
      },
    });
    bottomCell.attach({ getBoundingClientRect: () => ({ top: 460, height: 40 }) });
    targetCell.attach({ getBoundingClientRect: () => ({ top: 820, height: 40 }) });

    model.attachViewport(scrollNode);
    model.onViewportLayout(200);
    model.onScroll(800, 200);
    model.onContentSizeChange(2000);
    scheduler.flush();
    expect(targetSnap.mounted).toBe(true);

    // Inactive content-size changes do not poison lastContentHeight or schedule work while hidden.
    model.setActive(false);
    model.onContentSizeChange(500);
    expect(scheduler.pendingCount()).toBe(0);

    // Reopening preserves scrollY until active content height arrives; active 500 is NOT deduped
    // against the inactive event and clamps scrollY so the bottom cell mounts.
    model.setActive(true);
    expect(targetSnap.mounted).toBe(true);
    model.onContentSizeChange(500);
    scheduler.flush();
    expect(bottomSnap.mounted).toBe(true);
  });

  it("skips onCellLayout passes for unmounted placeholders with unchanged height", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: 200 }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 2000 }),
      }),
    };

    const farCell = model.createCell({ parent: null, publish: () => {} });
    farCell.attach({ getBoundingClientRect: () => ({ top: 1500, height: 40 }) });
    model.attachViewport(scrollNode);
    model.onViewportLayout(200);
    scheduler.flush();

    // First layout for the unmounted placeholder runs; repeats with same height are skipped.
    farCell.recordLayoutHeight(40);
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.flush();

    farCell.recordLayoutHeight(40);
    farCell.recordLayoutHeight(40);
    expect(scheduler.pendingCount()).toBe(0);

    // Changing placeholder height still triggers a measurement pass.
    farCell.recordLayoutHeight(70);
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.flush();

    // Returning to the original height triggers again.
    farCell.recordLayoutHeight(40);
    expect(scheduler.pendingCount()).toBe(1);
  });

  it("records a mounted cell's height even when it matches the previous placeholder height", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    let cellTop = 1500;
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
    cell.setEstimate(40);
    cell.attach({ getBoundingClientRect: () => ({ top: cellTop, height: 40 }) });
    model.attachViewport(scrollNode);
    model.onViewportLayout(200);
    scheduler.flush();
    expect(snap).toEqual({ mounted: false, measured: null });

    // Offscreen placeholder lays out at estimated height 40 (not mounted, so measured stays null).
    cell.recordLayoutHeight(40);
    scheduler.flush();
    expect(snap).toEqual({ mounted: false, measured: null });

    // Cell scrolls into reach; updateCells measures before mounting, so measured is still null.
    cellTop = 0;
    model.onScroll(0, 200);
    scheduler.flush();
    expect(snap).toEqual({ mounted: true, measured: null });

    // Mounted children lay out at 40 (matching placeholder height): must record measured height
    // without scheduling a redundant cell-layout pass.
    cell.recordLayoutHeight(40);
    expect(scheduler.pendingCount()).toBe(0);

    // Hiding the panel unmounts without a re-measure pass: snapshot must retain measured height 40.
    model.setActive(false);
    expect(snap).toEqual({ mounted: false, measured: { height: 40, estimate: 40 } });
  });

  it("re-measures nested cells accurately when a sibling height changes without caching event.y", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);

    let siblingHeight = 500;
    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: 200 }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 2000 }),
      }),
    };

    let siblingSnap: CellSnapshot = INITIAL_CELL;
    let outerSnap: CellSnapshot = INITIAL_CELL;
    let nestedSnap: CellSnapshot = INITIAL_CELL;

    const sibling = model.createCell({
      parent: null,
      publish: (next) => {
        siblingSnap = next;
      },
    });
    const outer = model.createCell({
      parent: null,
      publish: (next) => {
        outerSnap = next;
      },
    });
    const nested = model.createCell({
      parent: outer,
      publish: (next) => {
        nestedSnap = next;
      },
    });

    sibling.attach({ getBoundingClientRect: () => ({ top: 0, height: siblingHeight }) });
    outer.attach({ getBoundingClientRect: () => ({ top: siblingHeight, height: 80 }) });
    // Nested cell stays at y = 0 relative to `outer`, so only its content-space top shifts.
    nested.attach({ getBoundingClientRect: () => ({ top: siblingHeight, height: 40 }) });
    model.attachViewport(scrollNode);

    expect(siblingSnap.mounted).toBe(true);
    expect(outerSnap.mounted).toBe(false);
    expect(nestedSnap.mounted).toBe(false);

    // Sibling shrinks (e.g. text un-wraps or collapses) pulling outer + nested into reach.
    siblingHeight = 100;
    sibling.recordLayoutHeight(siblingHeight);
    scheduler.flush();

    expect(outerSnap.mounted).toBe(true);
    expect(nestedSnap.mounted).toBe(true);

    // Sibling grows taller (e.g. text re-wraps on narrow pane) pushing outer + nested out of reach.
    siblingHeight = 600;
    sibling.recordLayoutHeight(siblingHeight);
    scheduler.flush();

    expect(outerSnap.mounted).toBe(false);
    expect(nestedSnap.mounted).toBe(false);
  });

  it("does not schedule frames before attachViewport or after detach, and updates cleanly on attach", () => {
    const scheduler = createManualScheduler();
    const model = createGpuiViewportWindowModel(scheduler);
    const region = {};

    let nearSnap: CellSnapshot = INITIAL_CELL;
    let farSnap: CellSnapshot = INITIAL_CELL;
    const nearCell = model.createCell({
      parent: null,
      publish: (next) => {
        nearSnap = next;
      },
    });
    const farCell = model.createCell({
      parent: null,
      publish: (next) => {
        farSnap = next;
      },
    });
    nearCell.attach({ getBoundingClientRect: () => ({ top: 0, height: 40 }) });
    farCell.attach({ getBoundingClientRect: () => ({ top: 840, height: 40 }) });

    // Pre-attach events record state without scheduling frames on a detached model.
    model.onViewportLayout(200);
    model.onContentSizeChange(2000);
    model.notifyContentRegionLayout({ region, y: 0, height: 2000 });
    model.notifyContentLayout();
    model.onScroll(800, 200);
    nearCell.recordLayoutHeight(40);
    model.cellEvents.onFocus(nearCell);
    model.cellEvents.onBlur(nearCell);
    expect(scheduler.pendingCount()).toBe(0);

    // Attaching synchronizes immediately using the recorded viewport/scroll state and drains blurs.
    const scrollNode: NativeScrollContainerNode = {
      getBoundingClientRect: () => ({ top: 0, height: 200 }),
      getInnerViewRef: () => ({
        getBoundingClientRect: () => ({ top: 0, height: 2000 }),
      }),
    };
    const detach = model.attachViewport(scrollNode);
    expect(scheduler.pendingCount()).toBe(0);
    expect(nearSnap.mounted).toBe(false);
    expect(farSnap.mounted).toBe(true);

    // Detaching cancels any pending frame and suppresses scheduling on late post-unmount callbacks.
    model.onScroll(760, 200);
    expect(scheduler.pendingCount()).toBe(1);
    detach();
    expect(scheduler.pendingCount()).toBe(0);

    model.onScroll(760, 0);
    model.onScroll(0, 200);
    model.onViewportLayout(180);
    model.onContentSizeChange(1800);
    model.notifyContentRegionLayout({ region, y: 100, height: 1700 });
    model.notifyContentLayout();
    farCell.recordLayoutHeight(50);
    model.cellEvents.onFocus(farCell);
    model.cellEvents.onBlur(farCell);
    expect(scheduler.pendingCount()).toBe(0);

    // Re-attaching restores synchronous measurement and frame scheduling.
    const detachAgain = model.attachViewport(scrollNode);
    expect(nearSnap.mounted).toBe(true);
    expect(farSnap.mounted).toBe(false);

    model.onScroll(800, 200);
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.flush();
    expect(nearSnap.mounted).toBe(false);
    expect(farSnap.mounted).toBe(true);

    detachAgain();
  });
});
