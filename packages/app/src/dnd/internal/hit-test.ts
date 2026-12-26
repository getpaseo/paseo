import type { DragPayload, DragPointer, DropContext, WindowRect } from "../types";
import type { SnapshottedDropTarget } from "./types";

export function pointInRect(x: number, y: number, r: WindowRect): boolean {
  return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
}

export function rectContainsRect(outer: WindowRect, inner: WindowRect): boolean {
  return (
    inner.x >= outer.x - 1 &&
    inner.y >= outer.y - 1 &&
    inner.x + inner.width <= outer.x + outer.width + 1 &&
    inner.y + inner.height <= outer.y + outer.height + 1
  );
}

function comparePrecedence(a: SnapshottedDropTarget, b: SnapshottedDropTarget): number {
  if (a.registration.priority !== b.registration.priority) {
    return b.registration.priority - a.registration.priority;
  }
  if (a.depth !== b.depth) return b.depth - a.depth;
  const aHasB = rectContainsRect(a.rect, b.rect);
  const bHasA = rectContainsRect(b.rect, a.rect);
  if (aHasB !== bHasA) return aHasB ? 1 : -1;
  const areaDiff = a.rect.width * a.rect.height - b.rect.width * b.rect.height;
  return areaDiff !== 0 ? areaDiff : b.registration.sequence - a.registration.sequence;
}

function isPointerWithinContainingViewports(
  target: SnapshottedDropTarget,
  x: number,
  y: number,
): boolean {
  for (const container of target.scrollContainers) {
    if (!pointInRect(x, y, container.rect)) return false;
  }
  return true;
}

export function hitTestTargets(
  targets: readonly SnapshottedDropTarget[],
  pointer: DragPointer,
  payload: DragPayload,
): SnapshottedDropTarget | null {
  let winner: SnapshottedDropTarget | null = null;
  for (const target of targets) {
    if (target.registration.disabled) continue;
    if (!pointInRect(pointer.x, pointer.y, target.rect)) continue;
    if (!isPointerWithinContainingViewports(target, pointer.x, pointer.y)) continue;
    if (!target.registration.accepts(payload)) continue;
    if (winner === null || comparePrecedence(target, winner) < 0) winner = target;
  }
  return winner;
}

export function buildDropContext(
  target: SnapshottedDropTarget,
  payload: DragPayload,
  pointer: DragPointer,
): DropContext {
  const { x, y, width, height } = target.rect;
  return {
    payload,
    pointer,
    targetRect: { x, y, width, height },
    localPoint: { x: pointer.x - x, y: pointer.y - y },
  };
}
