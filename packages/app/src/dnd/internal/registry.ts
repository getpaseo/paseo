import type { DragPayload, WindowRect } from "../types";
import { pointInRect, rectContainsRect } from "./hit-test";
import {
  measureNodeInWindow,
  nodeContainsNode,
  readDomScrollMetrics,
  type MeasureNodeFn,
} from "./measure";
import type {
  DropTargetRegistration,
  DropTargetRegistrationInput,
  MeasuredTargetRect,
  RegistrationHandle,
  ScrollContainerRegistration,
  ScrollContainerRegistrationInput,
  SnapshottedDropTarget,
  SnapshottedScrollContainer,
} from "./types";

function isPromise<T>(v: T | Promise<T>): v is Promise<T> {
  return typeof v === "object" && v !== null && "then" in v;
}

/**
 * Computes the window-coordinate bounding box covering a container's full scrollable content so
 * mounted offscreen rows on native/GPUI (where DOM `.contains()` is absent) are still associated
 * with their enclosing scroll container before scrolling brings them into the viewport.
 */
function scrollableContentBounds(c: SnapshottedScrollContainer): WindowRect {
  const { rect, scrollOffset, contentSize } = c;
  if (c.registration.axis === "vertical") {
    return {
      x: rect.x,
      y: rect.y - scrollOffset,
      width: rect.width,
      height: Math.max(rect.height, contentSize),
    };
  }
  return {
    x: rect.x - scrollOffset,
    y: rect.y,
    width: Math.max(rect.width, contentSize),
    height: rect.height,
  };
}

function insideContainer(
  t: DropTargetRegistration,
  r: WindowRect,
  c: SnapshottedScrollContainer,
): boolean {
  if (t.scrollContainerId !== undefined) return t.scrollContainerId === c.id;
  const dom = nodeContainsNode(c.registration.getNode(), t.getNode());
  if (dom !== null) return dom;
  if (rectContainsRect(r, c.rect)) return false;
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  return pointInRect(cx, cy, scrollableContentBounds(c));
}

export function createDragRegistry(options: { readonly measureNode?: MeasureNodeFn } = {}) {
  const measure = options.measureNode ?? measureNodeInWindow;
  const targets = new Map<string, DropTargetRegistration>();
  const containers = new Map<string, ScrollContainerRegistration>();
  let seq = 1;
  let activeDragId = -1;
  let snapTargets: SnapshottedDropTarget[] = [];
  let snapContainers: SnapshottedScrollContainer[] = [];
  const deltas = new Map<string, { dx: number; dy: number }>();

  function addContainer(reg: ScrollContainerRegistration, m: MeasuredTargetRect): void {
    const live = containers.get(reg.id);
    if (!live || live.token !== reg.token) return;
    const dom = readDomScrollMetrics(live.getNode(), live.axis);
    const tr = live.getMetrics();
    const fallbackVp = live.axis === "vertical" ? m.rect.height : m.rect.width;
    const viewportSize = tr.viewportSize > 0 ? tr.viewportSize : (dom?.viewportSize ?? fallbackVp);
    const contentSize = tr.contentSize > 0 ? tr.contentSize : (dom?.contentSize ?? viewportSize);
    const scrollOffset = tr.contentSize > 0 ? tr.scrollOffset : (dom?.scrollOffset ?? 0);
    snapContainers.push({
      id: live.id,
      token: live.token,
      rect: { ...m.rect },
      scrollOffset,
      viewportSize,
      contentSize,
      registration: live,
    });
  }

  function addTarget(reg: DropTargetRegistration, m: MeasuredTargetRect): void {
    const live = targets.get(reg.id);
    if (!live || live.token !== reg.token) return;
    const rect: WindowRect = { ...m.rect };
    const matchedContainers: SnapshottedScrollContainer[] = [];
    for (const c of snapContainers) {
      if (!insideContainer(live, rect, c)) continue;
      matchedContainers.push(c);
      const d = deltas.get(c.id);
      if (d) {
        rect.x -= d.dx;
        rect.y -= d.dy;
      }
    }
    snapTargets.push({
      id: live.id,
      token: live.token,
      depth: m.depth,
      scrollContainers: matchedContainers,
      rect,
      registration: live,
    });
  }

  function recomputeTargetContainers(): void {
    for (const t of snapTargets) {
      t.scrollContainers = snapContainers.filter((c) => insideContainer(t.registration, t.rect, c));
    }
  }

  function collect<T>(
    items: Iterable<T>,
    getNode: (item: T) => unknown,
    onMeasured: (item: T, m: MeasuredTargetRect) => void,
    dragId: number,
    pending: Promise<void>[],
  ): void {
    for (const item of items) {
      const m = measure(getNode(item));
      if (m === null) continue;
      if (isPromise(m)) {
        pending.push(
          m.then((r) => {
            if (r && activeDragId === dragId) onMeasured(item, r);
            return;
          }),
        );
      } else {
        onMeasured(item, m);
      }
    }
  }

  function shiftTargetsInContainer(
    container: SnapshottedScrollContainer,
    dx: number,
    dy: number,
  ): void {
    const acc = deltas.get(container.id);
    if (acc) {
      acc.dx += dx;
      acc.dy += dy;
    } else {
      deltas.set(container.id, { dx, dy });
    }
    for (const t of snapTargets) {
      if (!t.scrollContainers.includes(container)) continue;
      t.rect = {
        x: t.rect.x - dx,
        y: t.rect.y - dy,
        width: t.rect.width,
        height: t.rect.height,
      };
    }
  }

  return {
    registerTarget(
      input: DropTargetRegistrationInput,
    ): RegistrationHandle<DropTargetRegistrationInput> {
      const token = Symbol(input.id);
      const sequence = seq++;
      const initial: DropTargetRegistration = { ...input, sequence, token };
      targets.set(input.id, initial);

      return {
        update(next) {
          const current = targets.get(input.id);
          if (!current || current.token !== token) return;
          const updated: DropTargetRegistration = { ...next, sequence, token };
          targets.set(input.id, updated);
          for (const snap of snapTargets) {
            if (snap.token === token) snap.registration = updated;
          }
        },
        unregister() {
          const current = targets.get(input.id);
          if (current?.token === token) {
            targets.delete(input.id);
          }
          snapTargets = snapTargets.filter((snap) => snap.token !== token);
        },
      };
    },

    registerScrollContainer(
      input: ScrollContainerRegistrationInput,
    ): RegistrationHandle<ScrollContainerRegistrationInput> {
      const token = Symbol(input.id);
      const initial: ScrollContainerRegistration = { ...input, token };
      containers.set(input.id, initial);

      return {
        update(next) {
          const current = containers.get(input.id);
          if (!current || current.token !== token) return;
          const updated: ScrollContainerRegistration = { ...next, token };
          containers.set(input.id, updated);
          for (const snap of snapContainers) {
            if (snap.token === token) snap.registration = updated;
          }
        },
        unregister() {
          const current = containers.get(input.id);
          if (current?.token === token) {
            containers.delete(input.id);
          }
          snapContainers = snapContainers.filter((snap) => snap.token !== token);
          for (const t of snapTargets) {
            t.scrollContainers = t.scrollContainers.filter((c) => c.token !== token);
          }
        },
      };
    },

    snapshotForDrag(input: {
      dragId: number;
      payload: DragPayload;
      onAsyncSnapshotReady: (dragId: number) => void;
    }): Promise<void> | null {
      activeDragId = input.dragId;
      snapTargets = [];
      snapContainers = [];
      deltas.clear();
      const pending: Promise<void>[] = [];

      const enabledContainers = Array.from(containers.values()).filter((c) => !c.disabled);
      const matchingTargets = Array.from(targets.values()).filter(
        (t) => !t.disabled && t.accepts(input.payload),
      );

      collect(
        enabledContainers,
        (c) => c.getNode(),
        (c, m) => {
          addContainer(c, m);
          recomputeTargetContainers();
        },
        input.dragId,
        pending,
      );
      collect(matchingTargets, (t) => t.getNode(), addTarget, input.dragId, pending);

      if (pending.length === 0) return null;
      return Promise.all(pending).then(() => {
        if (activeDragId === input.dragId) input.onAsyncSnapshotReady(input.dragId);
        return;
      });
    },

    getSnapshottedTargets: (): readonly SnapshottedDropTarget[] => snapTargets,
    getSnapshottedScrollContainers: (): readonly SnapshottedScrollContainer[] => snapContainers,

    /**
     * Single reconciliation path for both auto-scroll frames and external scroll events:
     * updates the container's tracked offset and shifts cached target rects inside that container.
     */
    applyScrollOffset(containerId: string, nextOffset: number): boolean {
      const c = snapContainers.find((e) => e.id === containerId);
      if (!c || nextOffset === c.scrollOffset) return false;
      const delta = nextOffset - c.scrollOffset;
      c.scrollOffset = nextOffset;
      const dx = c.registration.axis === "horizontal" ? delta : 0;
      const dy = c.registration.axis === "vertical" ? delta : 0;
      shiftTargetsInContainer(c, dx, dy);
      return true;
    },

    clearSnapshots() {
      activeDragId = -1;
      snapTargets = [];
      snapContainers = [];
      deltas.clear();
    },
  };
}
