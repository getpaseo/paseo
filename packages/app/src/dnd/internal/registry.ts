import type { DragPayload, WindowRect } from "../types";
import { rectContainsRect } from "./hit-test";
import {
  measureNodeInWindow,
  nodeContainsNode,
  readDomScrollMetrics,
  type MeasureNodeFn,
} from "./measure";
import type {
  DropTargetRegistration,
  MeasuredTargetRect,
  ScrollContainerRegistration,
  SnapshottedDropTarget,
  SnapshottedScrollContainer,
} from "./types";

function isPromise<T>(v: T | Promise<T>): v is Promise<T> {
  return typeof v === "object" && v !== null && "then" in v;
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
  return (
    cx >= c.rect.x &&
    cx <= c.rect.x + c.rect.width &&
    cy >= c.rect.y &&
    cy <= c.rect.y + c.rect.height
  );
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
    const dom = readDomScrollMetrics(reg.getNode(), reg.axis);
    const tr = reg.getMetrics();
    const fallbackVp = reg.axis === "vertical" ? m.rect.height : m.rect.width;
    const viewportSize = tr.viewportSize > 0 ? tr.viewportSize : (dom?.viewportSize ?? fallbackVp);
    const contentSize = tr.contentSize > 0 ? tr.contentSize : (dom?.contentSize ?? viewportSize);
    const scrollOffset = tr.contentSize > 0 ? tr.scrollOffset : (dom?.scrollOffset ?? 0);
    snapContainers.push({
      id: reg.id,
      axis: reg.axis,
      edgePx: reg.edgePx,
      maxSpeedPx: reg.maxSpeedPx,
      rect: { ...m.rect },
      scrollOffset,
      viewportSize,
      contentSize,
      registration: reg,
    });
  }

  function addTarget(reg: DropTargetRegistration, m: MeasuredTargetRect): void {
    const rect: WindowRect = { ...m.rect };
    const ids: string[] = [];
    for (const c of snapContainers) {
      if (!insideContainer(reg, rect, c)) continue;
      ids.push(c.id);
      const d = deltas.get(c.id);
      if (d) {
        rect.x -= d.dx;
        rect.y -= d.dy;
      }
    }
    snapTargets.push({
      id: reg.id,
      priority: reg.priority,
      depth: m.depth,
      sequence: reg.sequence,
      scrollContainerIds: ids,
      rect,
      registration: reg,
    });
  }

  function upsertTarget(input: Omit<DropTargetRegistration, "sequence">): DropTargetRegistration {
    const existing = targets.get(input.id);
    const reg: DropTargetRegistration = {
      ...input,
      sequence: existing ? existing.sequence : seq++,
    };
    targets.set(input.id, reg);
    for (let i = 0; i < snapTargets.length; i += 1) {
      if (snapTargets[i].id === input.id)
        snapTargets[i] = { ...snapTargets[i], priority: reg.priority, registration: reg };
    }
    return reg;
  }

  function upsertContainer(reg: ScrollContainerRegistration): void {
    containers.set(reg.id, reg);
    for (let i = 0; i < snapContainers.length; i += 1) {
      if (snapContainers[i].id === reg.id) {
        snapContainers[i] = {
          ...snapContainers[i],
          axis: reg.axis,
          edgePx: reg.edgePx,
          maxSpeedPx: reg.maxSpeedPx,
          registration: reg,
        };
      }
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

  return {
    registerTarget(input: Omit<DropTargetRegistration, "sequence">) {
      const reg = upsertTarget(input);
      return () => {
        if (targets.get(input.id) === reg) targets.delete(input.id);
        snapTargets = snapTargets.filter((e) => e.id !== input.id);
      };
    },
    updateTarget(input: Omit<DropTargetRegistration, "sequence">): void {
      upsertTarget(input);
    },
    registerScrollContainer(reg: ScrollContainerRegistration) {
      upsertContainer(reg);
      return () => {
        if (containers.get(reg.id) === reg) containers.delete(reg.id);
        snapContainers = snapContainers.filter((e) => e.id !== reg.id);
      };
    },
    updateScrollContainer: upsertContainer,
    snapshotForDrag(input: {
      dragId: number;
      payload: DragPayload;
      onAsyncSnapshotReady: (dragId: number) => void;
    }) {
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
          snapTargets = snapTargets.map((t) => ({
            ...t,
            scrollContainerIds: snapContainers
              .filter((sc) => insideContainer(t.registration, t.rect, sc))
              .map((sc) => sc.id),
          }));
        },
        input.dragId,
        pending,
      );
      collect(matchingTargets, (t) => t.getNode(), addTarget, input.dragId, pending);
      if (pending.length > 0) {
        void Promise.all(pending).then(() => {
          if (activeDragId === input.dragId) input.onAsyncSnapshotReady(input.dragId);
          return;
        });
      }
    },
    getSnapshottedTargets: (): readonly SnapshottedDropTarget[] => snapTargets,
    getSnapshottedScrollContainers: (): readonly SnapshottedScrollContainer[] => snapContainers,
    shiftTargetsInScrollContainer(id: string, dx: number, dy: number) {
      if (dx === 0 && dy === 0) return;
      const acc = deltas.get(id);
      if (acc) {
        acc.dx += dx;
        acc.dy += dy;
      } else deltas.set(id, { dx, dy });
      for (const t of snapTargets) {
        if (t.scrollContainerIds.includes(id)) {
          t.rect = {
            x: t.rect.x - dx,
            y: t.rect.y - dy,
            width: t.rect.width,
            height: t.rect.height,
          };
        }
      }
    },
    syncExternalScrollOffset(id: string, nextOffset: number): boolean {
      const c = snapContainers.find((e) => e.id === id);
      if (!c || nextOffset === c.scrollOffset) return false;
      const d = nextOffset - c.scrollOffset;
      c.scrollOffset = nextOffset;
      this.shiftTargetsInScrollContainer(
        id,
        c.axis === "horizontal" ? d : 0,
        c.axis === "vertical" ? d : 0,
      );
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
