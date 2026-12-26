import type { ReactNode } from "react";
import type {
  DragAxis,
  DragPayload,
  DragPayloadMap,
  DragPointer,
  DropAccepts,
  DropContext,
  ScrollAxis,
  WindowRect,
} from "../types";

export type MeasureRectFn = (cb: (rect: WindowRect | null) => void) => void;
export interface DropTargetSpec {
  id: string;
  accepts: DropAccepts<keyof DragPayloadMap>;
  disabled: boolean;
  priority: number;
  depth: number;
  scrollContainerIds: readonly string[];
  measure: MeasureRectFn;
  onEnter?: (ctx: DropContext) => void;
  onMove?: (ctx: DropContext) => void;
  onLeave?: () => void;
  onDrop: (ctx: DropContext) => void;
}
export interface ScrollContainerSpec {
  id: string;
  axis: ScrollAxis;
  edgePx?: number;
  maxSpeedPx?: number;
  disabled: boolean;
  parentScrollContainerIds: readonly string[];
  measure: MeasureRectFn;
  scrollTo: (offset: number) => void;
}
export interface ActivateDragInput<P extends DragPayload = DragPayload> {
  sourceId: string;
  payload: P;
  axis?: DragAxis;
  pointer: { x: number; y: number };
  renderPreview?: (payload: P) => ReactNode;
  onDragStart?: (payload: P) => void;
  onDragEnd?: (result: { payload: P; dropped: boolean }) => void;
}
export interface DragSessionClock {
  now: () => number;
  requestFrame: (cb: () => void) => number;
  cancelFrame: (id: number) => void;
}
export interface OverlaySnapshot {
  dragId: number;
  renderPreview: () => ReactNode;
}
type Ref = { id: string; token: number } | null;
interface ScrollMetrics {
  offset: number;
  content: number;
  viewport: number;
  echo: { origin: number; target: number; dir: -1 | 1; untilMs: number } | null;
}
interface ActiveState {
  dragId: number;
  sourceId: string;
  payload: DragPayload;
  axis: DragAxis;
  sx: number;
  sy: number;
  pointer: DragPointer;
  hovered: Ref;
  overlay: OverlaySnapshot | null;
  notifyEnd?: (dropped: boolean) => void;
}

const okRect = (r: WindowRect | null | undefined): r is WindowRect =>
  Boolean(r && r.width > 0 && r.height > 0 && Number.isFinite(r.x + r.y + r.width + r.height));
const hasPt = (r: WindowRect, x: number, y: number) =>
  x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
const eligible = (spec: DropTargetSpec, p: DragPayload) =>
  !spec.disabled &&
  (typeof spec.accepts === "function" ? spec.accepts(p) : spec.accepts.includes(p.kind));
const sameRef = (a: Ref, b: Ref) => Boolean(a && b && a.id === b.id && a.token === b.token);
const mkPtr = (axis: DragAxis, sx: number, sy: number, rx: number, ry: number): DragPointer => {
  const x = axis === "vertical" ? sx : rx;
  const y = axis === "horizontal" ? sy : ry;
  return { x, y, dx: x - sx, dy: y - sy };
};
const mkCtx = (payload: DragPayload, pointer: DragPointer, rect: WindowRect): DropContext => ({
  payload,
  pointer,
  targetRect: rect,
  localPoint: { x: pointer.x - rect.x, y: pointer.y - rect.y },
});
const DEFAULT_CLOCK: DragSessionClock = {
  now: () => Date.now(),
  requestFrame: (cb) =>
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(cb)
      : Number(setTimeout(cb, 16)),
  cancelFrame: (id) =>
    typeof cancelAnimationFrame === "function" ? cancelAnimationFrame(id) : clearTimeout(id),
};

function edgeStep(ptr: DragPointer, r: WindowRect, spec: ScrollContainerSpec): number {
  const edge = spec.edgePx ?? 48;
  const max = spec.maxSpeedPx ?? 16;
  if (edge <= 0 || max <= 0) return 0;
  const [p, ps, pl, c, s, len] =
    spec.axis === "vertical"
      ? [ptr.x, r.x, r.width, ptr.y, r.y, r.height]
      : [ptr.y, r.y, r.height, ptr.x, r.x, r.width];
  if (p < ps || p > ps + pl || len <= 0 || c < s || c > s + len) return 0;
  const z = Math.min(edge, len / 2);
  if (c < s + z) return -((s + z - c) / z) * max;
  return c > s + len - z ? ((c - (s + len - z)) / z) * max : 0;
}

export function createDragSession(options?: {
  clock?: DragSessionClock;
  onOverlayPointerMove?: (x: number, y: number) => void;
}) {
  const clock = options?.clock ?? DEFAULT_CLOCK;
  let onOverlayMove = options?.onOverlayPointerMove ?? null;
  let nextToken = 0;
  let nextDragId = 0;
  let active: ActiveState | null = null;
  let frameId: number | null = null;

  const targets = new Map<string, { token: number; spec: DropTargetSpec }>();
  const containers = new Map<
    string,
    { token: number; spec: ScrollContainerSpec; m: ScrollMetrics }
  >();
  const snapT = new Map<string, WindowRect>();
  const snapC = new Map<string, WindowRect>();
  const inFlight = new Set<string>();
  const stateSubs = new Set<() => void>();
  const overlaySubs = new Set<() => void>();

  const emit = (s: Set<() => void>) => s.forEach((fn) => fn());
  const sub = (s: Set<() => void>, fn: () => void) => (s.add(fn), () => void s.delete(fn));
  const byTok = <T extends { token: number }>(m: Map<string, T>, id: string, tok: number) => {
    const e = m.get(id);
    return e && e.token === tok ? e : null;
  };
  const getTarget = (ref: Ref) => (ref ? byTok(targets, ref.id, ref.token) : null);
  const clearSnaps = () => {
    if (frameId !== null) clock.cancelFrame(frameId);
    frameId = null;
    snapT.clear();
    snapC.clear();
    inFlight.clear();
  };

  function hitTest(x: number, y: number) {
    let best: { id: string; token: number; rect: WindowRect; spec: DropTargetSpec } | null = null;
    for (const [id, rect] of snapT) {
      const e = targets.get(id);
      if (!e || !okRect(rect) || !hasPt(rect, x, y)) continue;
      if (
        e.spec.scrollContainerIds.some((cid) => {
          const vp = snapC.get(cid);
          return !okRect(vp) || !hasPt(vp, x, y);
        })
      )
        continue;
      const hi =
        !best ||
        e.spec.priority > best.spec.priority ||
        (e.spec.priority === best.spec.priority && e.spec.depth > best.spec.depth);
      if (hi) best = { id, token: e.token, rect, spec: e.spec };
    }
    return best;
  }

  function shiftBy(cid: string, axis: ScrollAxis, delta: number) {
    if (delta === 0) return;
    const mv = (r: WindowRect) =>
      axis === "vertical" ? { ...r, y: r.y - delta } : { ...r, x: r.x - delta };
    for (const [id, r] of snapT)
      if (targets.get(id)?.spec.scrollContainerIds.includes(cid)) snapT.set(id, mv(r));
    for (const [id, r] of snapC)
      if (containers.get(id)?.spec.parentScrollContainerIds.includes(cid)) snapC.set(id, mv(r));
  }

  function evalHit() {
    if (!active) return;
    const { payload, pointer, hovered: prev } = active;
    const hit = hitTest(pointer.x, pointer.y);
    const same = sameRef(prev, hit);
    if (prev && !same) {
      active.hovered = null;
      getTarget(prev)?.spec.onLeave?.();
      emit(stateSubs);
    }
    const entry = active && hit ? getTarget(hit) : null;
    if (!active || !hit || !entry) return;
    const ctx = mkCtx(payload, pointer, hit.rect);
    active.hovered = { id: hit.id, token: hit.token };
    if (!same) {
      emit(stateSubs);
      entry.spec.onEnter?.(ctx);
    }
    if (active && sameRef(active.hovered, hit)) entry.spec.onMove?.(ctx);
  }

  function runAutoScroll(apply: boolean): boolean {
    if (!active) return false;
    const nowMs = apply ? clock.now() : 0;
    let moved = false;
    for (const { spec, m } of containers.values()) {
      const r = spec.disabled ? undefined : snapC.get(spec.id);
      const step = r ? edgeStep(active.pointer, r, spec) : 0;
      const max = Math.max(0, m.content - m.viewport);
      if (!((step > 0 && m.offset < max) || (step < 0 && m.offset > 0))) continue;
      if (!apply) return true;
      const next = Math.max(0, Math.min(max, m.offset + step));
      const delta = next - m.offset;
      if (delta === 0) continue;
      const dir: -1 | 1 = delta > 0 ? 1 : -1;
      m.echo = {
        origin: m.echo?.dir === dir ? m.echo.origin : m.offset,
        target: next,
        dir,
        untilMs: nowMs + 250,
      };
      m.offset = next;
      moved = true;
      spec.scrollTo(next);
      shiftBy(spec.id, spec.axis, delta);
    }
    return moved;
  }

  function scheduleScroll() {
    if (frameId !== null || !runAutoScroll(false)) return;
    frameId = clock.requestFrame(() => {
      frameId = null;
      if (runAutoScroll(true)) evalHit();
      scheduleScroll();
    });
  }

  function measureOnce(key: string, measure: MeasureRectFn, cb: (r: WindowRect | null) => void) {
    if (!active || inFlight.has(key)) return;
    const { dragId } = active;
    inFlight.add(key);
    measure((rect) => {
      inFlight.delete(key);
      if (active?.dragId === dragId) cb(okRect(rect) ? { ...rect } : null);
    });
  }

  const measureTarget = (e: { token: number; spec: DropTargetSpec }) => {
    if (!active || !eligible(e.spec, active.payload)) return;
    const ref = { id: e.spec.id, token: e.token };
    measureOnce(`t:${active.dragId}:${ref.id}:${ref.token}`, e.spec.measure, (rect) => {
      const cur = rect && active ? getTarget(ref) : null;
      if (!cur || !active || !rect || !eligible(cur.spec, active.payload)) return;
      snapT.set(ref.id, rect);
      evalHit();
    });
  };

  const measureContainer = (e: { token: number; spec: ScrollContainerSpec }) => {
    if (!active) return;
    const { id } = e.spec;
    measureOnce(`c:${active.dragId}:${id}:${e.token}`, e.spec.measure, (rect) => {
      if (!byTok(containers, id, e.token)) return;
      if (rect) snapC.set(id, rect);
      else snapC.delete(id);
      evalHit();
      scheduleScroll();
    });
  };

  const finishIdle = () => {
    active = null;
    clearSnaps();
    emit(overlaySubs);
    emit(stateSubs);
  };

  function cancel() {
    if (!active) return;
    const end = active;
    finishIdle();
    getTarget(end.hovered)?.spec.onLeave?.();
    end.notifyEnd?.(false);
  }

  return {
    getStatus: (): "idle" | "active" => (active ? "active" : "idle"),
    isDraggingSource: (id: string) => active?.sourceId === id,
    isTargetOver: (id: string) => active?.hovered?.id === id,
    canTargetDrop: (id: string) => {
      const e = active ? targets.get(id) : undefined;
      return Boolean(e && active && eligible(e.spec, active.payload));
    },
    getOverlaySnapshot: () => active?.overlay ?? null,
    setOverlayPointerListener: (fn: ((x: number, y: number) => void) | null) =>
      void (onOverlayMove = fn),
    subscribeState: (fn: () => void) => sub(stateSubs, fn),
    subscribeOverlay: (fn: () => void) => sub(overlaySubs, fn),
    registerTarget: (spec: DropTargetSpec) => {
      const e = { token: ++nextToken, spec };
      targets.set(spec.id, e);
      if (active) {
        snapT.delete(spec.id);
        measureTarget(e);
        emit(stateSubs);
      }
      return e.token;
    },
    updateTarget: (id: string, token: number, spec: DropTargetSpec) => {
      const e = byTok(targets, id, token);
      if (!e) return false;
      const prevLeave = e.spec.onLeave;
      e.spec = spec;
      if (!active) return true;
      emit(stateSubs);
      if (!eligible(spec, active.payload)) {
        snapT.delete(id);
        if (sameRef(active.hovered, { id, token })) {
          active.hovered = null;
          prevLeave?.();
        }
        evalHit();
      } else if (snapT.has(id)) evalHit();
      else measureTarget(e);
      return true;
    },
    unregisterTarget: (id: string, token: number) => {
      if (!byTok(targets, id, token)) return false;
      targets.delete(id);
      snapT.delete(id);
      if (active && sameRef(active.hovered, { id, token })) {
        active.hovered = null;
        emit(stateSubs);
        evalHit();
      }
      return true;
    },
    registerContainer: (spec: ScrollContainerSpec) => {
      const e = { token: ++nextToken, spec, m: { offset: 0, content: 0, viewport: 0, echo: null } };
      containers.set(spec.id, e);
      if (active) {
        snapC.delete(spec.id);
        measureContainer(e);
      }
      return e.token;
    },
    updateContainer: (id: string, token: number, spec: ScrollContainerSpec) => {
      const c = byTok(containers, id, token);
      if (!c) return false;
      c.spec = spec;
      if (active && !snapC.has(id)) measureContainer(c);
      else if (active && !spec.disabled) scheduleScroll();
      return true;
    },
    unregisterContainer: (id: string, token: number) => {
      if (!byTok(containers, id, token)) return false;
      containers.delete(id);
      snapC.delete(id);
      if (active) evalHit();
      return true;
    },
    reportContainerScroll: (
      id: string,
      token: number,
      p: { offset?: number; contentSize?: number; viewportSize?: number },
    ) => {
      const c = byTok(containers, id, token);
      if (!c) return;
      const { m } = c;
      if (p.contentSize !== undefined) m.content = p.contentSize;
      if (p.viewportSize !== undefined) m.viewport = p.viewportSize;
      if (p.offset !== undefined && Number.isFinite(p.offset)) {
        const e = m.echo;
        const stale =
          e &&
          clock.now() <= e.untilMs &&
          ((e.dir === 1 && p.offset >= e.origin && p.offset < e.target) ||
            (e.dir === -1 && p.offset <= e.origin && p.offset > e.target));
        if (!stale) {
          m.echo = null;
          const delta = p.offset - m.offset;
          m.offset = p.offset;
          if (active && delta !== 0) {
            shiftBy(id, c.spec.axis, delta);
            evalHit();
          }
        }
      }
      if (active) scheduleScroll();
    },
    activate: <P extends DragPayload>(input: ActivateDragInput<P>) => {
      if (active) cancel();
      const dragId = ++nextDragId;
      const { payload, renderPreview, onDragEnd } = input;
      const { x: sx, y: sy } = input.pointer;
      active = {
        dragId,
        sourceId: input.sourceId,
        payload,
        axis: input.axis ?? "both",
        sx,
        sy,
        pointer: { x: sx, y: sy, dx: 0, dy: 0 },
        hovered: null,
        overlay: renderPreview ? { dragId, renderPreview: () => renderPreview(payload) } : null,
        notifyEnd: onDragEnd ? (dropped) => onDragEnd({ payload, dropped }) : undefined,
      };
      clearSnaps();
      onOverlayMove?.(sx, sy);
      emit(overlaySubs);
      emit(stateSubs);
      input.onDragStart?.(payload);
      if (active?.dragId !== dragId) return dragId;
      containers.forEach(measureContainer);
      targets.forEach(measureTarget);
      return dragId;
    },
    move: (rawX: number, rawY: number) => {
      if (!active) return;
      active.pointer = mkPtr(active.axis, active.sx, active.sy, rawX, rawY);
      onOverlayMove?.(active.pointer.x, active.pointer.y);
      evalHit();
      scheduleScroll();
    },
    drop: (finalPoint?: { x: number; y: number }) => {
      if (!active) return false;
      const end = active;
      if (finalPoint) end.pointer = mkPtr(end.axis, end.sx, end.sy, finalPoint.x, finalPoint.y);
      const hit = hitTest(end.pointer.x, end.pointer.y);
      const dropEntry = getTarget(hit);
      const prev = getTarget(end.hovered);
      finishIdle();
      const same = sameRef(end.hovered, hit);
      if (prev && !same) prev.spec.onLeave?.();
      if (dropEntry && hit) dropEntry.spec.onDrop(mkCtx(end.payload, end.pointer, hit.rect));
      if (prev && same) prev.spec.onLeave?.();
      end.notifyEnd?.(dropEntry !== null);
      return dropEntry !== null;
    },
    cancel,
  };
}

export type DragSession = ReturnType<typeof createDragSession>;
