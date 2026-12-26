import type { DragPayload, DropContext, WindowRect } from "../types";
import {
  measureNodeInWindow,
  nodeContainsNode,
  readDomScrollMetrics,
  type MeasureNodeFn,
} from "./measure";
import type {
  DropTargetRegistrationInput,
  MeasuredTargetRect,
  RegistrationHandle,
  ScrollContainerRegistration,
  ScrollContainerRegistrationInput,
  SnapshottedDropTarget,
  SnapshottedScrollContainer,
  StoredDropTargetRegistration,
} from "./types";

function isPromise<T>(v: T | Promise<T>): v is Promise<T> {
  return typeof v === "object" && v !== null && "then" in v;
}

function wrapTargetRegistration<P extends DragPayload>(
  input: DropTargetRegistrationInput<P>,
  sequence: number,
  token: symbol,
): StoredDropTargetRegistration {
  return {
    id: input.id,
    priority: input.priority,
    disabled: input.disabled,
    sequence,
    token,
    depth: input.depth,
    scrollContainerId: input.scrollContainerId,
    getNode: input.getNode,
    accepts: (payload) => input.accepts(payload),
    dispatchEnter(ctx: DropContext) {
      if (input.onEnter && input.accepts(ctx.payload)) {
        input.onEnter({ ...ctx, payload: ctx.payload });
      }
    },
    dispatchMove(ctx: DropContext) {
      if (input.onMove && input.accepts(ctx.payload)) {
        input.onMove({ ...ctx, payload: ctx.payload });
      }
    },
    onLeave: input.onLeave,
    dispatchDrop(ctx: DropContext) {
      if (input.accepts(ctx.payload)) {
        input.onDrop({ ...ctx, payload: ctx.payload });
      }
    },
  };
}

/**
 * Determines container membership strictly from explicit ancestry (`scrollContainerId` on
 * native/GPUI or DOM `.contains()` on web). Never guesses by geometry so sibling drop zones
 * outside a list are never misclassified as hidden rows.
 */
function belongsToContainer(
  target: StoredDropTargetRegistration,
  container: SnapshottedScrollContainer,
): boolean {
  if (target.scrollContainerId !== undefined) {
    return target.scrollContainerId === container.id;
  }
  return nodeContainsNode(container.registration.getNode(), target.getNode()) === true;
}

function createManagedHandle<
  TInput extends { readonly id: string },
  TReg extends { readonly id: string; readonly token: symbol },
  TSnap extends { readonly token: symbol; registration: TReg },
>(options: {
  readonly map: Map<string, TReg>;
  readonly getSnapshots: () => readonly TSnap[];
  readonly filterSnapshots: (predicate: (snap: TSnap) => boolean) => void;
  readonly createReg: (input: TInput, token: symbol) => TReg;
  readonly initial: TInput;
  readonly onUnregister?: (token: symbol) => void;
}): RegistrationHandle<TInput> {
  const token = Symbol(options.initial.id);
  const initialReg = options.createReg(options.initial, token);
  options.map.set(options.initial.id, initialReg);

  return {
    update(next) {
      const current = options.map.get(options.initial.id);
      if (!current || current.token !== token) return;
      const updated = options.createReg(next, token);
      options.map.set(options.initial.id, updated);
      for (const snap of options.getSnapshots()) {
        if (snap.token === token) snap.registration = updated;
      }
    },
    unregister() {
      const current = options.map.get(options.initial.id);
      if (current?.token === token) {
        options.map.delete(options.initial.id);
      }
      options.filterSnapshots((snap) => snap.token !== token);
      options.onUnregister?.(token);
    },
  };
}

export function createDragRegistry(options: { readonly measureNode?: MeasureNodeFn } = {}) {
  const measure = options.measureNode ?? measureNodeInWindow;
  const targets = new Map<string, StoredDropTargetRegistration>();
  const containers = new Map<string, ScrollContainerRegistration>();
  let seq = 1;
  let activeDragId = -1;
  let pendingContainerCount = 0;
  let snapTargets: SnapshottedDropTarget[] = [];
  let stagedTargets: Array<{ reg: StoredDropTargetRegistration; measured: MeasuredTargetRect }> =
    [];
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

  function commitTarget(reg: StoredDropTargetRegistration, m: MeasuredTargetRect): void {
    const live = targets.get(reg.id);
    if (!live || live.token !== reg.token) return;
    // Withhold a child target if its declared scroll container is registered but failed to measure,
    // so clipped rows never accept drops without a known viewport clip rect.
    if (live.scrollContainerId !== undefined && containers.has(live.scrollContainerId)) {
      const hasMeasuredContainer = snapContainers.some((c) => c.id === live.scrollContainerId);
      if (!hasMeasuredContainer) return;
    }
    const rect: WindowRect = { ...m.rect };
    const matchedContainers: SnapshottedScrollContainer[] = [];
    for (const c of snapContainers) {
      if (!belongsToContainer(live, c)) continue;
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
      depth: live.depth ?? m.depth,
      scrollContainers: matchedContainers,
      rect,
      registration: live,
    });
  }

  function stageOrCommitTarget(reg: StoredDropTargetRegistration, m: MeasuredTargetRect): void {
    if (pendingContainerCount > 0) {
      stagedTargets.push({ reg, measured: m });
      return;
    }
    commitTarget(reg, m);
  }

  function flushStagedTargets(): void {
    if (pendingContainerCount > 0 || stagedTargets.length === 0) return;
    const batch = stagedTargets;
    stagedTargets = [];
    for (const entry of batch) {
      commitTarget(entry.reg, entry.measured);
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
    registerTarget<P extends DragPayload>(
      initial: DropTargetRegistrationInput<P>,
    ): RegistrationHandle<DropTargetRegistrationInput<P>> {
      const sequence = seq++;
      return createManagedHandle({
        map: targets,
        getSnapshots: () => snapTargets,
        filterSnapshots: (predicate) => {
          snapTargets = snapTargets.filter(predicate);
        },
        createReg: (input, token) => wrapTargetRegistration(input, sequence, token),
        initial,
        onUnregister(token) {
          stagedTargets = stagedTargets.filter((entry) => entry.reg.token !== token);
        },
      });
    },

    registerScrollContainer(
      initial: ScrollContainerRegistrationInput,
    ): RegistrationHandle<ScrollContainerRegistrationInput> {
      return createManagedHandle({
        map: containers,
        getSnapshots: () => snapContainers,
        filterSnapshots: (predicate) => {
          snapContainers = snapContainers.filter(predicate);
        },
        createReg: (input, token) => ({ ...input, token }),
        initial,
        onUnregister(token) {
          for (const t of snapTargets) {
            t.scrollContainers = t.scrollContainers.filter((c) => c.token !== token);
          }
        },
      });
    },

    snapshotForDrag(dragId: number, payload: DragPayload): Promise<void> | null {
      activeDragId = dragId;
      pendingContainerCount = 0;
      snapTargets = [];
      stagedTargets = [];
      snapContainers = [];
      deltas.clear();
      const pending: Promise<void>[] = [];

      // Measure every registered scroll container (even when auto-scroll is disabled) so viewport
      // clipping always remains enforced for child targets.
      for (const c of containers.values()) {
        const m = measure(c.getNode());
        if (m === null) continue;
        if (isPromise(m)) {
          pendingContainerCount += 1;
          pending.push(
            m.then((r) => {
              if (activeDragId !== dragId) return;
              if (r) addContainer(c, r);
              pendingContainerCount -= 1;
              flushStagedTargets();
              return;
            }),
          );
        } else {
          addContainer(c, m);
        }
      }

      for (const t of targets.values()) {
        if (t.disabled || !t.accepts(payload)) continue;
        const m = measure(t.getNode());
        if (m === null) continue;
        if (isPromise(m)) {
          pending.push(
            m.then((r) => {
              if (r && activeDragId === dragId) stageOrCommitTarget(t, r);
              return;
            }),
          );
        } else {
          stageOrCommitTarget(t, m);
        }
      }

      if (pending.length === 0) return null;
      return Promise.all(pending).then(() => undefined);
    },

    getSnapshottedTargets: (): readonly SnapshottedDropTarget[] => snapTargets,
    getSnapshottedScrollContainers: (): readonly SnapshottedScrollContainer[] => snapContainers,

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
      pendingContainerCount = 0;
      snapTargets = [];
      stagedTargets = [];
      snapContainers = [];
      deltas.clear();
    },
  };
}
