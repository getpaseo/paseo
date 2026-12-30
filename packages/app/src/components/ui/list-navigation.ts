import type { PointerEvent } from "react-native";

export type VerticalNavigationKey = "ArrowDown" | "ArrowUp" | "Home" | "End";

export interface PointerPoint {
  x: number;
  y: number;
}

export interface NavigableItem {
  id: string;
  disabled: boolean;
}

interface FocusableNode {
  focus?: (options?: { preventScroll?: boolean }) => void;
}

export function findFirstEnabledItem<T extends NavigableItem>(items: readonly T[]): T | null {
  return items.find((item) => !item.disabled) ?? null;
}

/**
 * Resolves the next enabled item for vertical keyboard navigation (`ArrowDown`, `ArrowUp`,
 * `Home`, `End`), skipping disabled items and wrapping around the list cleanly.
 */
export function resolveVerticalNavigationTarget<T extends NavigableItem>(
  items: readonly T[],
  currentId: string | null,
  key: VerticalNavigationKey,
): T | null {
  const enabled = items.filter((item) => !item.disabled);
  if (enabled.length === 0) return null;
  if (key === "Home") return enabled[0] ?? null;
  if (key === "End") return enabled[enabled.length - 1] ?? null;

  const currentIndex = currentId === null ? -1 : enabled.findIndex((item) => item.id === currentId);
  let nextIndex: number;
  if (key === "ArrowDown") {
    nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length;
  } else {
    nextIndex =
      currentIndex < 0 ? enabled.length - 1 : (currentIndex - 1 + enabled.length) % enabled.length;
  }
  return enabled[nextIndex] ?? null;
}

export function isHoverPointerEvent(event: PointerEvent): boolean {
  return event.nativeEvent.pointerType !== "touch";
}

export function readPointerPoint(event: PointerEvent): PointerPoint | null {
  const native = event.nativeEvent as Partial<{
    clientX: number;
    clientY: number;
    pageX: number;
    pageY: number;
  }>;
  const x = native.clientX ?? native.pageX;
  const y = native.clientY ?? native.pageY;
  if (typeof x !== "number" || typeof y !== "number") return null;
  return { x, y };
}

export function hasPointerMoved(previous: PointerPoint | null, next: PointerPoint): boolean {
  if (!previous) return true;
  return previous.x !== next.x || previous.y !== next.y;
}

export function focusElementNode(node: unknown, options?: { preventScroll?: boolean }): void {
  if (typeof node !== "object" || node === null) return;
  const focus = (node as FocusableNode).focus;
  if (typeof focus === "function") {
    focus.call(node, options);
  }
}
