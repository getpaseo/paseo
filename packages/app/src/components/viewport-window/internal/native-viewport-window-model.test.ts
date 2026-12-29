import { describe, expect, it } from "vitest";
import {
  createNativeViewportWindowModel,
  type CellSnapshot,
  type MeasurableNode,
  type NativeScrollContainerNode,
  type ViewportRect,
} from "./native-viewport-window-model";

function createManualFrames() {
  let nextId = 0;
  const pending = new Map<number, () => void>();
  return {
    requestFrame(callback: () => void): number {
      const id = ++nextId;
      pending.set(id, callback);
      return id;
    },
    cancelFrame(id: number): void {
      pending.delete(id);
    },
    flush() {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
    pendingCount() {
      return pending.size;
    },
  };
}

function createFakeScrollHost(options: {
  viewportTop?: number;
  viewportHeight: number;
  fabricScrollLag?: () => number;
}) {
  let viewportHeight = options.viewportHeight;
  const viewportTop = options.viewportTop ?? 40;
  const getLag = options.fabricScrollLag ?? (() => 0);

  const innerNode: MeasurableNode = {
    getBoundingClientRect: (): ViewportRect => ({
      top: viewportTop - getLag(),
      height: 10_000,
    }),
  };

  const scrollNode: NativeScrollContainerNode = {
    getBoundingClientRect: (): ViewportRect => ({
      top: viewportTop,
      height: viewportHeight,
    }),
    getInnerViewRef: () => innerNode,
    getNativeScrollRef: () => scrollNode,
  };

  function makeCellNode(getContentTop: () => number, getHeight: () => number): MeasurableNode {
    return {
      getBoundingClientRect: (): ViewportRect => ({
        top: viewportTop - getLag() + getContentTop(),
        height: getHeight(),
      }),
    };
  }

  return {
    scrollNode,
    makeCellNode,
    setViewportHeight(next: number) {
      viewportHeight = next;
    },
  };
}

describe("createNativeViewportWindowModel", () => {
  it("bounds initial mounted cells on a 158-item list and reveals cells as scroll advances even when Fabric scrollOffset lags", () => {
    const frames = createManualFrames();
    let fabricLag = 0;
    const host = createFakeScrollHost({
      viewportHeight: 200,
      fabricScrollLag: () => fabricLag,
    });
    const model = createNativeViewportWindowModel(frames);

    const itemCount = 158;
    const itemHeight = 40;
    const snapshots = new Map<number, CellSnapshot>();
    const detaches: Array<() => void> = [];

    for (let index = 0; index < itemCount; index += 1) {
      const cell = model.createCell({
        parent: null,
        publish: (snapshot) => snapshots.set(index, snapshot),
      });
      cell.setEstimate(itemHeight);
      detaches.push(
        cell.attach(
          host.makeCellNode(
            () => index * itemHeight,
            () => itemHeight,
          ),
        ),
      );
    }

    // Viewport attaches in parent useLayoutEffect after children attach: initial visible + 1x
    // overscan cells mount synchronously without waiting for an animation frame.
    const detachViewport = model.attachViewport(host.scrollNode);
    const mountedCount = () => [...snapshots.values()].filter((s) => s.mounted).length;

    expect(mountedCount()).toBeGreaterThan(0);
    expect(mountedCount()).toBeLessThan(20);
    expect(snapshots.get(0)?.mounted).toBe(true);
    expect(snapshots.get(157)?.mounted).toBeFalsy();

    // Scroll to the bottom while Fabric's shadow-tree scrollOffset lags at 0 (simulated live
    // GPUI scroll). Content-space subtraction cancels out the lag.
    fabricLag = 0;
    model.onScroll(itemCount * itemHeight - 200, 200);
    frames.flush();

    expect(snapshots.get(157)?.mounted).toBe(true);
    expect(snapshots.get(0)?.mounted).toBe(false);
    expect(mountedCount()).toBeLessThan(20);

    // Even if Fabric later catches up to a different offset, coordinates remain stable.
    fabricLag = 3000;
    model.onScroll(2000, 200);
    frames.flush();

    expect(snapshots.get(50)?.mounted).toBe(true);
    expect(snapshots.get(0)?.mounted).toBe(false);
    expect(snapshots.get(157)?.mounted).toBe(false);

    for (const detach of detaches) detach();
    detachViewport();
  });

  it("preserves measured height across unmount and adjusts by estimate delta", () => {
    const frames = createManualFrames();
    const host = createFakeScrollHost({ viewportHeight: 200 });
    const model = createNativeViewportWindowModel(frames);
    const detachViewport = model.attachViewport(host.scrollNode);

    let snapshot: CellSnapshot = { mounted: false, measured: null };
    const cell = model.createCell({
      parent: null,
      publish: (next) => {
        snapshot = next;
      },
    });
    cell.setEstimate(40);
    const detach = cell.attach(
      host.makeCellNode(
        () => 0,
        () => 72,
      ),
    );
    expect(snapshot.mounted).toBe(true);

    // Scroll far away so the cell unmounts after recording its real 72px height.
    model.onScroll(2000, 200);
    frames.flush();

    expect(snapshot.mounted).toBe(false);
    expect(snapshot.measured).toEqual({ height: 72, estimate: 40 });

    detach();
    detachViewport();
  });

  it("keeps held and focused cells mounted when scrolled away, propagating holds to parent cells", () => {
    const frames = createManualFrames();
    const host = createFakeScrollHost({ viewportHeight: 200 });
    const model = createNativeViewportWindowModel(frames);
    const detachViewport = model.attachViewport(host.scrollNode);

    let parentSnap: CellSnapshot = { mounted: false, measured: null };
    let childSnap: CellSnapshot = { mounted: false, measured: null };
    let focusedSnap: CellSnapshot = { mounted: false, measured: null };

    const parentCell = model.createCell({
      parent: null,
      publish: (next) => {
        parentSnap = next;
      },
    });
    const detachParent = parentCell.attach(
      host.makeCellNode(
        () => 0,
        () => 80,
      ),
    );

    const childCell = model.createCell({
      parent: parentCell,
      publish: (next) => {
        childSnap = next;
      },
    });
    const detachChild = childCell.attach(
      host.makeCellNode(
        () => 0,
        () => 40,
      ),
    );

    const focusedCell = model.createCell({
      parent: null,
      publish: (next) => {
        focusedSnap = next;
      },
    });
    const detachFocused = focusedCell.attach(
      host.makeCellNode(
        () => 80,
        () => 40,
      ),
    );

    const releaseHold = childCell.hold();
    focusedCell.setFocused(true);

    model.onScroll(2000, 200);
    frames.flush();

    expect(parentSnap.mounted).toBe(true);
    expect(childSnap.mounted).toBe(true);
    expect(focusedSnap.mounted).toBe(true);

    releaseHold();
    focusedCell.setFocused(false);
    frames.flush();

    expect(childSnap.mounted).toBe(false);
    expect(parentSnap.mounted).toBe(false);
    expect(focusedSnap.mounted).toBe(false);

    detachFocused();
    detachChild();
    detachParent();
    detachViewport();
  });

  it("unmounts all non-held cells when inactive/collapsed and restores synchronously when reopened", () => {
    const frames = createManualFrames();
    const host = createFakeScrollHost({ viewportHeight: 200 });
    const model = createNativeViewportWindowModel(frames);
    const detachViewport = model.attachViewport(host.scrollNode);

    let snap: CellSnapshot = { mounted: false, measured: null };
    const cell = model.createCell({
      parent: null,
      publish: (next) => {
        snap = next;
      },
    });
    const detach = cell.attach(
      host.makeCellNode(
        () => 0,
        () => 40,
      ),
    );
    expect(snap.mounted).toBe(true);

    model.setActive(false);
    expect(snap.mounted).toBe(false);

    // Reopening restores synchronously without waiting for an animation frame.
    model.setActive(true);
    expect(snap.mounted).toBe(true);

    detach();
    detachViewport();
  });

  it("clamps stale scrollY when content shrinks so filtered rows mount immediately", () => {
    const frames = createManualFrames();
    const host = createFakeScrollHost({ viewportHeight: 200 });
    const model = createNativeViewportWindowModel(frames);
    const detachViewport = model.attachViewport(host.scrollNode);

    let snap: CellSnapshot = { mounted: false, measured: null };
    const cell = model.createCell({
      parent: null,
      publish: (next) => {
        snap = next;
      },
    });
    const detach = cell.attach(
      host.makeCellNode(
        () => 0,
        () => 40,
      ),
    );

    model.onScroll(3000, 200);
    frames.flush();
    expect(snap.mounted).toBe(false);

    // Filtering shrinks the list to 120px tall without a preceding onScroll event.
    model.onContentSizeChange(120);
    frames.flush();
    expect(snap.mounted).toBe(true);

    detach();
    detachViewport();
  });
});
